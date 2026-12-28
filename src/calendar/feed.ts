import { readCalendar, type CalendarContent } from "./events";
import type { CalendarFetch } from "./fetch";

/** Time between two fetches of the same address. */
const FETCH_INTERVAL_MS = 5 * 60_000;

/** The first failures are retried sooner: right after a wake the network is often not back yet. */
const RETRY_INTERVAL_MS = 60_000;
const QUICK_RETRIES = 2;

/** Age from which content counts as old without a failure, e.g. while the first fetch after a wake runs. */
const OLD_AFTER_MS = 2 * FETCH_INTERVAL_MS;

const DAY_MS = 24 * 60 * 60_000;

/** What is known about one address. `failed` refers to the latest finished fetch. */
export type CalendarReading = { content?: CalendarContent; old: boolean; failed: boolean };

type FeedRecord = { startedAt: number; expired?: boolean; failures: number; problem?: string; content?: CalendarContent; contentAt: number };

/** Fetches each address at most once per interval, however many keys show it, and keeps the last content. */
export class CalendarFeeds {
	readonly #records = new Map<string, FeedRecord>();
	readonly #inFlight = new Map<string, Promise<void>>();

	/**
	 * @param onResult Called after each fetch. `problem` is set only when it differs from the previous
	 * one, so logging it reports an outage once. It never holds the address or calendar content.
	 * @param now Wall clock in milliseconds.
	 */
	constructor(
		private readonly fetchIcs: (address: string) => Promise<CalendarFetch>,
		private readonly onResult: (problem?: string) => void,
		private readonly now: () => number
	) {}

	/** Starts a fetch for every address that is due and has none running. */
	fetchDue(addresses: Iterable<string>): void {
		for (const address of new Set(addresses)) {
			const record = this.#records.get(address);
			const isRetry = record !== undefined && record.failures > 0 && record.failures <= QUICK_RETRIES;
			const interval = isRetry ? RETRY_INTERVAL_MS : FETCH_INTERVAL_MS;
			// The absolute value also covers a clock that was set back.
			const isDue = record === undefined || Math.abs(this.now() - record.startedAt) >= interval;
			if (isDue && !this.#inFlight.has(address)) {
				this.#start(address);
			}
		}
	}

	/** Makes every address due and drops running fetches, e.g. on wake; the last content stays, marked as old. */
	expire(): void {
		this.#inFlight.clear();
		for (const [address, record] of this.#records) {
			this.#records.set(address, { ...record, startedAt: -Infinity, expired: true });
		}
	}

	reading(address: string): CalendarReading {
		const record = this.#records.get(address);
		if (record === undefined) {
			return { old: false, failed: false };
		}
		const age = Math.abs(this.now() - record.contentAt);
		return { content: age < DAY_MS ? record.content : undefined, old: record.expired === true || age > OLD_AFTER_MS, failed: record.failures > 0 };
	}

	#start(address: string): void {
		const startedAt = this.now();
		const running = this.fetchIcs(address).then((result) => {
			// A wake may have replaced this fetch while it was running.
			if (this.#inFlight.get(address) !== running) {
				return;
			}
			this.#inFlight.delete(address);

			const previous = this.#records.get(address);
			const at = this.now();
			// Two days ahead, because content kept for a day must still cover the rest of the day after.
			const content = result.ok ? readCalendar(result.ics, new Date(at), new Date(at + 2 * DAY_MS)) : undefined;
			const problem = !result.ok ? result.reason
				: content === undefined ? "the response is not a calendar"
				: content.complete ? undefined : "some entries could not be read";
			this.#records.set(address, content === undefined
				? { startedAt, failures: (previous?.failures ?? 0) + 1, problem, content: previous?.content, contentAt: previous?.contentAt ?? at }
				: { startedAt, failures: 0, problem, content, contentAt: at });
			this.onResult(problem === previous?.problem ? undefined : problem);
		});
		this.#inFlight.set(address, running);
	}
}
