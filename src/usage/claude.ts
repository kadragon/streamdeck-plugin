import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
	NoUsageDataError,
	parseResetTimestamp,
	parseUsageTimestamp,
	isUsagePercent,
	type UsageReading,
	type UsageSample
} from "./types";

/**
 * Directory holding the files written by `scripts/statusline-usage-snapshot.sh`.
 *
 * Claude Code does not persist rate-limit percentages anywhere on disk; it only pushes them to the
 * status line on stdin. The snapshot script is what turns that transient payload into files.
 */
const DEFAULT_CLAUDE_DIR = path.join(os.homedir(), ".claude", "ai-usage");

/**
 * Maps a configured Claude directory, the value of `CLAUDE_CONFIG_DIR`, to the directory the snapshot
 * script writes under it, or `undefined` when none is configured.
 *
 * No shell expands a value typed into the Property Inspector, so a leading `~` is expanded here.
 */
export function claudeSnapshotDir(configDir: string | undefined): string | undefined {
	const trimmed = configDir?.trim();
	return trimmed ? path.join(trimmed.replace(/^~(?=$|[\\/])/, () => os.homedir()), "ai-usage") : undefined;
}

/** Herdr's own status-line capture; the app home honours `HERDR_APP_HOME` before its default. */
export function herdrSnapshotPath(env: NodeJS.ProcessEnv = process.env): string {
	const home = env.HERDR_APP_HOME || path.join(os.homedir(), ".config", "herdr-app");
	return path.join(home, "data", "account-usage-claude.json");
}

/** Latest observation. */
const SNAPSHOT_FILE = "claude.json";

/** One line per change in the weekly percentage, oldest first; the source of the burn-rate estimate. */
const HISTORY_FILE = "claude-history.jsonl";

/** Older history adds nothing to the estimate and the file is trimmed by the script anyway. */
const MAX_HISTORY_LINES = 400;

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Reads the newest weekly rate-limit observation captured by a Claude Code status line.
 *
 * Herdr's capture does not say which account it belongs to, so an explicit `dir` is read on its own:
 * otherwise a key set to one account could show another account's percentage.
 */
export async function readClaudeUsage(
	dir?: string,
	herdrSnapshot = dir === undefined ? herdrSnapshotPath() : undefined
): Promise<UsageReading> {
	const snapshotDir = dir ?? DEFAULT_CLAUDE_DIR;
	const herdr = herdrSnapshot === undefined ? undefined : await readHerdrSnapshot(herdrSnapshot);
	let latest: Omit<UsageReading, "history">;
	try {
		const wrapper = await readWrapperSnapshot(path.join(snapshotDir, SNAPSHOT_FILE));
		latest = herdr !== undefined && herdr.observedAt > wrapper.observedAt ? herdr : wrapper;
	} catch (error) {
		if (herdr === undefined || !(error instanceof NoUsageDataError)) {
			throw error;
		}
		latest = herdr;
	}
	// The wrapper history still drives the burn-rate estimate when Herdr holds the newer reading, but a
	// stale wrapper can hold samples from an earlier window that the monotonic reset heuristic cannot see.
	return { ...latest, history: await readHistory(path.join(snapshotDir, HISTORY_FILE), latest) };
}

async function readHerdrSnapshot(snapshotPath: string): Promise<Omit<UsageReading, "history"> | undefined> {
	let snapshot: { used?: unknown; reset?: unknown; observed?: unknown } | null;
	try {
		snapshot = JSON.parse(await fs.readFile(snapshotPath, "utf8"));
	} catch {
		return undefined;
	}

	// The Herdr status-line capture stores both timestamps in epoch seconds.
	const observedAt = typeof snapshot?.observed === "number" ? parseUsageTimestamp(snapshot.observed * 1000) : undefined;
	const resetsAt = typeof snapshot?.reset === "number" ? parseResetTimestamp(snapshot.reset) : undefined;
	if (!isUsagePercent(snapshot?.used) || observedAt === undefined || resetsAt === undefined) {
		return undefined;
	}

	return { usedPercent: snapshot.used, observedAt, resetsAt };
}

async function readWrapperSnapshot(snapshotPath: string): Promise<Omit<UsageReading, "history">> {

	let raw: string;
	try {
		raw = await fs.readFile(snapshotPath, "utf8");
	} catch {
		throw new NoUsageDataError(`Claude usage snapshot not found: ${snapshotPath}`);
	}

	const observation = parseWrapperObservation(raw);
	if (observation === undefined) {
		throw new NoUsageDataError(`Claude usage snapshot has no usable weekly observation: ${snapshotPath}`);
	}

	return observation;
}

/**
 * Parses one observation as the wrapper script records it, or `undefined` when it cannot be used.
 *
 * The script writes the same JSON object to the snapshot and to each history line, so both are read here.
 */
function parseWrapperObservation(json: string): Omit<UsageReading, "history"> | undefined {
	let snapshot: any;
	try {
		snapshot = JSON.parse(json);
	} catch {
		return undefined;
	}

	const weekly = snapshot?.seven_day;
	// Without a timestamp the reading cannot be judged fresh, and dating it to the epoch would render a
	// twenty-thousand-day "ago" caption. No usable time means no usable reading.
	const observedAt = parseUsageTimestamp(snapshot?.updated_at);
	if (!isUsagePercent(weekly?.used_percentage) || observedAt === undefined) {
		return undefined;
	}

	return {
		usedPercent: weekly.used_percentage,
		resetsAt: parseResetTimestamp(weekly.resets_at),
		observedAt
	};
}

/**
 * Reads earlier observations, oldest first. A missing or unreadable history simply means no estimate.
 */
async function readHistory(historyPath: string, latest: Omit<UsageReading, "history">): Promise<UsageSample[]> {
	let raw: string;
	try {
		raw = await fs.readFile(historyPath, "utf8");
	} catch {
		return [];
	}

	// A known window includes its start. Two readings exactly a week apart cannot share a window.
	let start = latest.resetsAt === undefined
		? latest.observedAt.getTime() - WEEK_MS + 1
		: latest.resetsAt.getTime() - WEEK_MS;
	const samples: UsageSample[] = [];
	const history = raw.split("\n").slice(-MAX_HISTORY_LINES).map(parseWrapperObservation);
	// Wrapper timestamps have only second precision. Use append order to break ties
	// when a concurrent writer advances history after we read the snapshot.
	const snapshotIndex = history.findLastIndex((entry) =>
		entry?.observedAt.getTime() === latest.observedAt.getTime() && entry.usedPercent === latest.usedPercent);
	for (const [index, observation] of history.entries()) {
		if (observation === undefined || observation.observedAt > latest.observedAt) {
			continue;
		}
		if (snapshotIndex >= 0 && index > snapshotIndex && observation.observedAt.getTime() === latest.observedAt.getTime()) {
			continue;
		}
		// An earlier snapshot may be the only one that reports a reset between readings.
		if (observation.resetsAt !== undefined && observation.resetsAt <= latest.observedAt) {
			start = Math.max(start, observation.resetsAt.getTime());
		}
		samples.push({ at: observation.observedAt, usedPercent: observation.usedPercent });
	}
	return samples.filter(({ at }) => at.getTime() >= start);
}
