import type { PullRead, PullRequest, PullSource } from "./types";

/** Time between two reads of the same source. */
const READ_INTERVAL_MS = 2 * 60_000;

/** The first failures are retried sooner: right after a wake the network is often not back yet. */
const RETRY_INTERVAL_MS = 30_000;
const QUICK_RETRIES = 2;

/** Age from which a result counts as old without a failure, e.g. when a key returns after a long pause. */
const OLD_AFTER_MS = 2 * READ_INTERVAL_MS;

/** Age at which the last result of a failing source says nothing about the present any more. */
const RESULT_LIFETIME_MS = 60 * 60_000;

/**
 * What is known about one source. `pulls` is the last result, `current` tells whether it is complete
 * and up to date. `problem` belongs to the latest finished read and is safe to log.
 */
export type PullReading = { pulls?: PullRequest[]; current: boolean; failed: boolean; problem?: string };

type SourceRecord = { startedAt: number; expired?: boolean; failures: number; problem?: string; pulls?: PullRequest[]; pullsAt: number };

/** Reads each source at most once per interval, however many keys show it, and keeps the last result. */
export class PullMonitor {
	readonly #records = new Map<PullSource, SourceRecord>();
	readonly #inFlight = new Map<PullSource, Promise<void>>();

	/**
	 * @param onResult Called after each read.
	 * @param now Wall clock in milliseconds.
	 */
	constructor(
		private readonly read: (source: PullSource) => Promise<PullRead>,
		private readonly onResult: () => void,
		private readonly now: () => number
	) {}

	/** Starts a read for every source that is due and has none running. */
	readDue(sources: Iterable<PullSource>): void {
		for (const source of new Set(sources)) {
			const record = this.#records.get(source);
			const isRetry = record !== undefined && record.failures > 0 && record.failures <= QUICK_RETRIES;
			const interval = isRetry ? RETRY_INTERVAL_MS : READ_INTERVAL_MS;
			// The absolute value also covers a clock that was set back.
			const isDue = record === undefined || Math.abs(this.now() - record.startedAt) >= interval;
			if (isDue && !this.#inFlight.has(source)) {
				this.#start(source);
			}
		}
	}

	/** Makes every source due and drops running reads, e.g. on wake; the last result stays, marked as old. */
	expire(): void {
		this.#inFlight.clear();
		for (const [source, record] of this.#records) {
			this.#records.set(source, { ...record, startedAt: -Infinity, expired: true });
		}
	}

	reading(source: PullSource): PullReading {
		const record = this.#records.get(source);
		if (record === undefined) {
			return { current: false, failed: false };
		}
		const age = Math.abs(this.now() - record.pullsAt);
		return {
			pulls: age < RESULT_LIFETIME_MS ? record.pulls : undefined,
			current: record.problem === undefined && record.expired !== true && age <= OLD_AFTER_MS,
			failed: record.problem !== undefined,
			problem: record.problem
		};
	}

	#start(source: PullSource): void {
		const startedAt = this.now();
		const running = this.read(source).catch((): PullRead => ({ ok: false, reason: "the read failed" })).then((result) => {
			// A wake may have replaced this read while it was running.
			if (this.#inFlight.get(source) !== running) {
				return;
			}
			this.#inFlight.delete(source);
			const previous = this.#records.get(source);
			this.#records.set(source, result.ok
				? { startedAt, failures: 0, problem: result.problem, pulls: result.pulls, pullsAt: this.now() }
				: { startedAt, failures: (previous?.failures ?? 0) + 1, problem: result.reason, pulls: previous?.pulls, pullsAt: previous?.pullsAt ?? this.now() });
			this.onResult();
		});
		this.#inFlight.set(source, running);
	}
}
