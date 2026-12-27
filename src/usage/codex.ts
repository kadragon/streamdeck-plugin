import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { currentWindowSamples } from "./burn-rate";
import { fetchCodexUsage, type CodexApiUsage as Observation, type CodexUsageOptions } from "./codex-api";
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

/** A rollout file and the state it was in when listed. */
type RolloutFile = {
	path: string;
	size: number;
	mtimeMs: number;
};

/** The sorted observations, kept so an untouched rollout set does not have to be re-read. */
let cached: { fingerprint: string; observations: Observation[] } | undefined;

// A cached API observation can outlive the rollout that supplied its countdown.
const borrowedResets = new WeakMap<Observation, Date>();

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
	// Check the clock before filesystem work can reorder overlapping callers.
	let rolloutError: unknown;
	const [api, observations] = await Promise.all([
		fetchCodexUsage(options),
		readRolloutObservations(sessionsDir).catch((err) => {
			rolloutError = err;
			return [];
		})
	]);

	if (api !== undefined) {
		// Rollouts may have advanced while the API answer was cached.
		const earlier = observations.filter(({ at }) => at <= api.at);
		const rolloutReset = earlier.at(-1)?.resetsAt;
		let resetsAt = api.resetsAt ?? borrowedResets.get(api);
		if (resetsAt === undefined && rolloutReset !== undefined && rolloutReset > api.at) {
			resetsAt = rolloutReset;
			borrowedResets.set(api, resetsAt);
		}
		return {
			usedPercent: api.usedPercent,
			resetsAt,
			observedAt: api.at,
			history: historyFor({ ...api, resetsAt }, earlier)
		};
	}

	const rollout = observations.at(-1);
	if (rollout === undefined) {
		throw rolloutError;
	}

	return {
		usedPercent: rollout.usedPercent,
		resetsAt: rollout.resetsAt,
		observedAt: rollout.at,
		history: historyFor(rollout, observations.slice(0, -1))
	};
}

/** Usage after a reset can exceed the previous reading before the next observation arrives. */
function historyFor(latest: Observation, earlier: Observation[]): UsageSample[] {
	const end = latest.at.getTime();
	let start = end - MAX_LOOKBACK_MS;
	if (latest.resetsAt !== undefined) {
		const windowStart = latest.resetsAt.getTime() - latest.windowSeconds * 1000;
		if (windowStart <= end) {
			start = Math.max(start, windowStart);
		}
	}

	// A previous observation may be the only one that reports the reset.
	for (const { resetsAt } of earlier) {
		if (resetsAt !== undefined && resetsAt.getTime() <= end) {
			start = Math.max(start, resetsAt.getTime());
		}
	}
	return earlier.filter(({ at }) => at.getTime() >= start).map(({ at, usedPercent }) => ({ at, usedPercent }));
}

/**
 * Reads the recent rate-limit observations Codex CLI recorded in `~/.codex/sessions`.
 *
 * Codex writes a `token_count` event carrying `rate_limits` on every turn, so a rollout holds a whole
 * series of observations, not just the latest — enough to estimate a burn rate without extra plumbing.
 */
async function readRolloutObservations(sessionsDir: string): Promise<Observation[]> {
	const files = await newestRollouts(sessionsDir);

	// While Codex sits idle the scan never accumulates enough span to stop early, so without this it
	// would re-read every rollout tail — megabytes — on each refresh, forever, to reproduce a reading
	// that cannot have changed. Codex only ever appends, so the sizes and mtimes of the files the scan
	// may read settle the question. All of them count: any session, not just the newest, can grow.
	const fingerprint = files.map((file) => `${file.path}:${file.size}:${file.mtimeMs}`).join("\n");
	if (cached?.fingerprint === fingerprint) {
		return cached.observations;
	}

	let observations: Observation[] = [];
	let complete = true;

	for (const file of files) {
		// Files are scanned most recently written first, and none holds an observation newer than its
		// last write. So once a file was last written before the period of interest, neither it nor any
		// later one can improve the reading. The collected span alone would not prove that: a resumed
		// session covers a long time by itself while other sessions hold the samples in between.
		const unreadAgeMs = latestTime(observations) - file.mtimeMs;
		if (unreadAgeMs >= MAX_LOOKBACK_MS || (unreadAgeMs >= TARGET_HISTORY_SPAN_MS && currentWindowSpan(observations) >= TARGET_HISTORY_SPAN_MS)) {
			break;
		}

		const tail = await readRolloutTail(file.path);
		if (tail === undefined) {
			// A temporary read failure can clear without changing the file's size or mtime.
			complete = false;
			continue;
		}

		// Trimmed on every pass, not once at the end: a resumed session's day-old sample would otherwise
		// stretch the collected span and stop the scan before the recent samples of other sessions.
		observations = withinLookback([...observations, ...tail]);
	}

	if (observations.length === 0) {
		throw new NoUsageDataError("no rate_limits event found in recent Codex rollouts");
	}

	observations.sort((a, b) => a.at.getTime() - b.at.getTime());
	if (complete) {
		cached = { fingerprint, observations };
	}
	return observations;
}

/**
 * Time covered by the observations that belong to the *current* window.
 *
 * Measuring the whole collection instead would stop the scan as soon as it reached back past a reset,
 * leaving the current window with too few samples to estimate a burn rate from.
 */
function currentWindowSpan(observations: Observation[]): number {
	const latest = observations.reduce((a, b) => a.at > b.at ? a : b);
	// Without a rollout boundary the endpoint alone may reveal a reset. Keep scanning within
	// the file and time limits so the cached observations cover that window too.
	if (latest.resetsAt === undefined) {
		return 0;
	}
	const samples = currentWindowSamples(historyFor(latest, observations));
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
 * Returns the observations in a rollout tail, or `undefined` if the read failed.
 */
async function readRolloutTail(file: string): Promise<Observation[] | undefined> {
	let tail: string;
	try {
		const handle = await fs.open(file, "r");
		try {
			const { size } = await handle.stat();
			// Include the preceding byte so a newline there preserves the first complete record.
			const start = Math.max(0, size - TAIL_BYTES - 1);
			const buffer = Buffer.alloc(size - start);
			await handle.read(buffer, 0, buffer.length, start);
			const newline = size > TAIL_BYTES ? buffer.indexOf("\n") : -1;
			tail = buffer.toString("utf8", newline + 1);
		} finally {
			await handle.close();
		}
	} catch {
		return undefined;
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
		windowSeconds: (weekly.window_minutes ?? 0) * 60,
		resetsAt: parseResetTimestamp(weekly.resets_at),
		at
	};
}
