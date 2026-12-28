import type { PullReading } from "./monitor";
import type { PullRequest } from "./types";

/** What the pull requests key shows. `old` marks counts that are not up to date or not complete. */
export type PullFace =
	| { state: "setup" | "invalid" | "loading" | "failed" }
	| { state: "counted"; open: number; failed: number; running: number; old: boolean };

/** The pull requests of all sources of a key in the order of its sources. */
export function waitingPulls(readings: (PullReading | "invalid")[]): PullRequest[] {
	return readings.flatMap((reading) => reading === "invalid" ? [] : reading.pulls ?? []);
}

/** Merges the sources of one key. Nothing waiting is claimed only when every source has just said so. */
export function pullFace(readings: (PullReading | "invalid")[]): PullFace {
	if (readings.length === 0) {
		return { state: "setup" };
	}
	const pulls = waitingPulls(readings);
	const old = readings.some((reading) => reading === "invalid" || !reading.current);
	if (pulls.length === 0 && old) {
		return { state: readings.some((reading) => reading !== "invalid" && reading.failed) ? "failed"
			: readings.some((reading) => reading !== "invalid" && !reading.current) ? "loading" : "invalid" };
	}
	return {
		state: "counted",
		open: pulls.length,
		failed: pulls.filter(({ ci }) => ci === "failed").length,
		running: pulls.filter(({ ci }) => ci === "running").length,
		old
	};
}
