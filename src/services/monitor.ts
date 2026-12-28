import type { ServiceCheck } from "./check";
import { FAILURES_BEFORE_DOWN, type ServiceReading } from "./status";

/** Time between two checks of the same URL. */
const CHECK_INTERVAL_MS = 60_000;

/**
 * Age at which a result is forgotten.
 *
 * Checks pause while no key is visible. A result from before a long pause is neither shown as current
 * nor counted as one of two failures in a row.
 */
const RESULT_LIFETIME_MS = 5 * 60_000;

type ServiceRecord = { startedAt: number; failures: number; responseMs?: number };

/** Checks each URL at most once per interval, however many keys show it. */
export class ServiceMonitor {
	readonly #records = new Map<string, ServiceRecord>();
	readonly #inFlight = new Map<string, Promise<void>>();

	/**
	 * @param onResult Called after each check. `failure` is set only on the first of a run of failures,
	 * so logging it reports an outage once rather than every minute.
	 * @param now Monotonic clock in milliseconds.
	 */
	constructor(
		private readonly check: (url: string) => Promise<ServiceCheck>,
		private readonly onResult: (url: string, failure?: string) => void,
		private readonly now: () => number
	) {}

	/** Starts a check for every URL that is due and has none running. */
	checkDue(urls: Iterable<string>): void {
		for (const url of new Set(urls)) {
			const record = this.#records.get(url);
			const isDue = record === undefined || this.now() - record.startedAt >= CHECK_INTERVAL_MS;
			if (isDue && !this.#inFlight.has(url)) {
				this.#start(url);
			}
		}
	}

	/** Forgets every result and running check, e.g. on wake, when none of them describes the present. */
	reset(): void {
		this.#records.clear();
		this.#inFlight.clear();
	}

	reading(url: string): ServiceReading {
		const record = this.#current(url);
		if (record !== undefined && record.failures >= FAILURES_BEFORE_DOWN) {
			return { state: "down" };
		}
		if (record?.responseMs === undefined) {
			return { state: "pending" };
		}
		return { state: "answered", responseMs: record.responseMs, retrying: record.failures > 0 };
	}

	#start(url: string): void {
		const startedAt = this.now();
		const running = this.check(url).then((result) => {
			// A reset may have replaced this check while it was running.
			if (this.#inFlight.get(url) !== running) {
				return;
			}
			this.#inFlight.delete(url);
			const previous = this.#current(url);
			if (result.ok) {
				this.#records.set(url, { startedAt, failures: 0, responseMs: result.responseMs });
				this.onResult(url);
				return;
			}
			const failures = (previous?.failures ?? 0) + 1;
			this.#records.set(url, { startedAt, failures, responseMs: previous?.responseMs });
			this.onResult(url, failures === 1 ? result.reason : undefined);
		});
		this.#inFlight.set(url, running);
	}

	#current(url: string): ServiceRecord | undefined {
		const record = this.#records.get(url);
		return record !== undefined && this.now() - record.startedAt < RESULT_LIFETIME_MS ? record : undefined;
	}
}
