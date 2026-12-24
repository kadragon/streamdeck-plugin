import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { currentWindowSamples } from "./burn-rate";
import { fetchCodexUsage, type CodexApiFailure } from "./codex-api";
import { pickWeeklyWindow } from "./codex-window";
import { NoUsageDataError, isUsagePercent, parseResetTimestamp, parseUsageTimestamp, type UsageReading, type UsageSample } from "./types";

/** How many of the most recent rollout files to inspect before giving up. */
const MAX_FILES_SCANNED = 12;

/** Once the current window's samples span this long, scanning older rollouts adds nothing useful. */
const TARGET_HISTORY_SPAN_MS = 2 * 60 * 60 * 1000;

/** Nothing older than this informs a *recent* burn rate, so the scan stops once it reaches back this far. */
const MAX_LOOKBACK_MS = 12 * 60 * 60 * 1000;

/** Only the tail of a rollout is read; token_count events are appended, so the newest are at the end. */
const TAIL_BYTES = 512 * 1024;

/**
 * One window of a Codex `rate_limits` payload.
 */
type CodexRateLimitWindow = {
	used_percent?: number;
	window_minutes?: number;
	resets_at?: number;
};

/**
 * A single `rate_limits` observation pulled out of a rollout.
 */
type Observation = {
	usedPercent: number;
	resetsAt?: Date;
	at: Date;
};

/** A rollout file and the state it was in when listed. */
type RolloutFile = {
	path: string;
	size: number;
	mtimeMs: number;
};

/** The last rollout reading, kept so an untouched rollout set does not have to be re-read. */
let cached: { fingerprint: string; reading: UsageReading } | undefined;

/**
 * Options for {@link readCodexUsage}.
 */
export type CodexUsageOptions = {
	/**
	 * Caller's clock, required because the usage endpoint's response carries no observation time and a
	 * reader may not invent one. It is not optional: an omitted clock used to disable the endpoint
	 * silently, with no type error and no log.
	 */
	now: Date;
	/** Credentials location and HTTP transport, overridden by tests so they never touch the network. */
	authPath?: string;
	fetchImpl?: typeof fetch;
	timeoutMs?: number;
	/** Reports why the endpoint produced no reading, once per live attempt; never on a cache hit. */
	onFailure?: (failure: CodexApiFailure) => void;
};

/**
 * Reads the weekly rate-limit percentage Codex reports, preferring the live usage endpoint.
 *
 * The rollout files only gain an observation when the user actually runs Codex, so after a few idle days
 * the key would show a days-old percentage and then go stale. The usage endpoint the Codex CLI polls
 * itself answers at any time, so it supplies the current percentage while the rollouts — which carry a
 * `rate_limits` payload per turn — still supply the series a burn rate is estimated from.
 *
 * When the endpoint cannot be reached or trusted, the result is exactly the rollout-only reading.
 */
export async function readCodexUsage(
	sessionsDir = path.join(os.homedir(), ".codex", "sessions"),
	options: CodexUsageOptions
): Promise<UsageReading> {
	let rollout: UsageReading | undefined;
	let rolloutError: unknown;
	try {
		rollout = await readRolloutUsage(sessionsDir);
	} catch (err) {
		rolloutError = err;
	}

	const now = options.now;
	const api = await fetchCodexUsage({
		now,
		authPath: options.authPath,
		fetchImpl: options.fetchImpl,
		timeoutMs: options.timeoutMs,
		onFailure: options.onFailure
	});

	if (api !== undefined) {
		// Every rollout observation is older than the endpoint's answer, so all of them — the latest
		// included — become history behind it. Old ones are dropped: the endpoint reading is always dated
		// to now, so nothing else marks the reading stale, and a days-old sample paired with a live one
		// would produce a confident burn rate across a reset the monotonic heuristic cannot see. No
		// projection is the honest answer.
		const history: UsageSample[] =
			rollout === undefined
				? []
				: [...rollout.history, { at: rollout.observedAt, usedPercent: rollout.usedPercent }].filter(
						(sample) => now.getTime() - sample.at.getTime() <= MAX_LOOKBACK_MS
					);

		// The reset time only feeds the countdown caption. The rollout's copy describes the same window, so
		// it stands in when the endpoint omits one — but only while it is still ahead of now: after a week
		// of idle Codex it has already passed, and the caption would count down to zero and stay there.
		const rolloutReset = rollout?.resetsAt !== undefined && rollout.resetsAt.getTime() > now.getTime() ? rollout.resetsAt : undefined;

		return { usedPercent: api.usedPercent, resetsAt: api.resetsAt ?? rolloutReset, observedAt: now, history };
	}

	if (rollout === undefined) {
		throw rolloutError;
	}

	return rollout;
}

/**
 * Reads the most recent weekly rate-limit percentage Codex CLI recorded in `~/.codex/sessions`.
 *
 * Codex writes a `token_count` event carrying `rate_limits` on every turn, so a rollout holds a whole
 * series of observations, not just the latest — enough to estimate a burn rate without extra plumbing.
 */
async function readRolloutUsage(sessionsDir: string): Promise<UsageReading> {
	const files = await newestRollouts(sessionsDir);

	// While Codex sits idle the scan never accumulates enough span to stop early, so without this it
	// would re-read every rollout tail — megabytes — on each refresh, forever, to reproduce a reading
	// that cannot have changed. Codex only ever appends, so the sizes and mtimes of the files the scan
	// may read settle the question. All of them count: any session, not just the newest, can grow.
	const fingerprint = files.map((file) => `${file.path}:${file.size}:${file.mtimeMs}`).join("\n");
	if (cached?.fingerprint === fingerprint) {
		return cached.reading;
	}

	let observations: Observation[] = [];

	for (const file of files) {
		// Files are scanned most recently written first, and none holds an observation newer than its
		// last write. So once a file was last written before the period of interest, neither it nor any
		// later one can improve the reading. The collected span alone would not prove that: a resumed
		// session covers a long time by itself while other sessions hold the samples in between.
		const unreadAgeMs = latestTime(observations) - file.mtimeMs;
		if (unreadAgeMs >= MAX_LOOKBACK_MS || (unreadAgeMs >= TARGET_HISTORY_SPAN_MS && currentWindowSpan(observations) >= TARGET_HISTORY_SPAN_MS)) {
			break;
		}

		// Trimmed on every pass, not once at the end: a resumed session's day-old sample would otherwise
		// stretch the collected span and stop the scan before the recent samples of other sessions.
		observations = withinLookback([...observations, ...(await readRolloutTail(file.path))]);
	}

	if (observations.length === 0) {
		throw new NoUsageDataError("no rate_limits event found in recent Codex rollouts");
	}

	observations.sort((a, b) => a.at.getTime() - b.at.getTime());
	const latest = observations[observations.length - 1];

	const reading: UsageReading = {
		usedPercent: latest.usedPercent,
		resetsAt: latest.resetsAt,
		observedAt: latest.at,
		history: observations.slice(0, -1).map(({ at, usedPercent }) => ({ at, usedPercent }))
	};

	cached = { fingerprint, reading };

	return reading;
}

/**
 * Time covered by the observations that belong to the *current* window.
 *
 * Measuring the whole collection instead would stop the scan as soon as it reached back past a reset,
 * leaving the current window with too few samples to estimate a burn rate from.
 */
function currentWindowSpan(observations: Observation[]): number {
	const samples = currentWindowSamples(observations.map(({ at, usedPercent }) => ({ at, usedPercent })));
	if (samples.length < 2) {
		return 0;
	}

	return samples[samples.length - 1].at.getTime() - samples[0].at.getTime();
}

/**
 * Drops observations too old, relative to the newest one, to inform a recent burn rate.
 */
function withinLookback(observations: Observation[]): Observation[] {
	const latest = latestTime(observations);
	return observations.filter(({ at }) => latest - at.getTime() <= MAX_LOOKBACK_MS);
}

/**
 * Time of the newest observation collected so far, or `-Infinity` before there is one.
 */
function latestTime(observations: Observation[]): number {
	return observations.reduce((latest, { at }) => Math.max(latest, at.getTime()), -Infinity);
}

/**
 * Lists the most recently written rollout files, newest first.
 *
 * Resuming a session appends to its old file, so the start time in the file name says nothing about how
 * recent its observations are; only the modification time does, at the price of a stat per file.
 */
async function newestRollouts(sessionsDir: string): Promise<RolloutFile[]> {
	let entries: Dirent[];
	try {
		entries = await fs.readdir(sessionsDir, { encoding: "utf8", recursive: true, withFileTypes: true });
	} catch {
		throw new NoUsageDataError(`Codex sessions directory not found: ${sessionsDir}`);
	}

	const files = await Promise.all(
		entries
			.filter((entry) => entry.isFile() && entry.name.startsWith("rollout-") && entry.name.endsWith(".jsonl"))
			.map((entry) => statRollout(path.join(entry.parentPath, entry.name)))
	);

	return files
		.filter((file): file is RolloutFile => file !== undefined)
		.sort((a, b) => b.mtimeMs - a.mtimeMs || path.basename(b.path).localeCompare(path.basename(a.path)))
		.slice(0, MAX_FILES_SCANNED);
}

/**
 * Stats one rollout, or returns `undefined` when it disappeared after it was listed.
 */
async function statRollout(file: string): Promise<RolloutFile | undefined> {
	try {
		const { size, mtimeMs } = await fs.stat(file);
		return { path: file, size, mtimeMs };
	} catch {
		return undefined;
	}
}

/**
 * Collects every `rate_limits` observation in the tail of a single rollout.
 */
async function readRolloutTail(file: string): Promise<Observation[]> {
	let tail: string;
	try {
		const handle = await fs.open(file, "r");
		try {
			const { size } = await handle.stat();
			const start = Math.max(0, size - TAIL_BYTES);
			const buffer = Buffer.alloc(size - start);
			await handle.read(buffer, 0, buffer.length, start);
			// A non-zero start almost certainly lands mid-line; that fragment is dropped below.
			tail = buffer.toString("utf8");
			if (start > 0) {
				tail = tail.slice(tail.indexOf("\n") + 1);
			}
		} finally {
			await handle.close();
		}
	} catch {
		return [];
	}

	return tail
		.split("\n")
		.filter((line) => line.includes(`"rate_limits"`))
		.map(toObservation)
		.filter((observation): observation is Observation => observation !== undefined);
}

/**
 * Converts a rollout line into an observation, or `undefined` when it carries no weekly percentage.
 */
function toObservation(line: string): Observation | undefined {
	let record: any;
	try {
		record = JSON.parse(line);
	} catch {
		return undefined;
	}

	const limits = record?.payload?.rate_limits ?? record?.rate_limits ?? record?.payload?.info?.rate_limits;
	const weekly = pickWeeklyWindow<CodexRateLimitWindow>(
		[limits?.primary, limits?.secondary],
		(window) => (window.window_minutes ?? 0) * 60
	);
	// A `null` percentage would otherwise pass an `=== undefined` guard and render as 0% — the one
	// misreport a quota gauge must never make.
	if (!isUsagePercent(weekly?.used_percent)) {
		return undefined;
	}

	// An observation with no usable time cannot be judged fresh and would enter the burn rate as a
	// same-instant sample, so it is dropped rather than dated to now.
	const at = parseUsageTimestamp(record?.timestamp);
	if (at === undefined) {
		return undefined;
	}

	return {
		usedPercent: weekly.used_percent,
		resetsAt: parseResetTimestamp(weekly.resets_at),
		at
	};
}
