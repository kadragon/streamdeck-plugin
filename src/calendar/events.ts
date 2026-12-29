import { expandRecurringEvent, sync, type DateWithTimeZone, type ParameterValue, type VEvent } from "node-ical";

/** One timed occurrence, in epoch milliseconds. Copies of it in other calendars share its `id`, even once moved. */
export type CalendarEvent = { id: string; title: string; start: number; end: number };

/**
 * `complete` is false when an entry could not be read, so an empty list does not prove a free day.
 * `hasElsewhere` tells whether the calendar has the occurrence with an `id` too, but not among `events`:
 * outside the period or as an all-day event. A cancelled one does not count.
 */
export type CalendarContent = { events: CalendarEvent[]; complete: boolean; hasElsewhere: (id: string) => boolean };

/** Longer than any key can show; a title of any length would otherwise be measured on every redraw. */
const MAX_TITLE_LENGTH = 100;

type Entry = Pick<VEvent, "start" | "end" | "datetype" | "summary" | "status" | "recurrenceid" | "rrule"> & { rdate?: unknown };

/**
 * Lists the timed, non-cancelled occurrences touching a period, or `undefined` for text that is not a
 * whole calendar, such as a sign-in page or a download that was cut off, or that the parser rejects.
 */
export function readCalendar(ics: string, from: Date, to: Date): CalendarContent | undefined {
	if (!/^\uFEFF?BEGIN:VCALENDAR\r?\n[^]*\nEND:VCALENDAR\s*$/.test(ics)) {
		return undefined;
	}
	try {
		return readEntries(ics, from, to);
	} catch {
		// The parser's message quotes the line it stopped at.
		return undefined;
	}
}

function readEntries(ics: string, from: Date, to: Date): CalendarContent {
	const events: CalendarEvent[] = [];
	const elsewhere = new Set<string>();
	const allSeries = new Map<string, VEvent>();
	let complete = true;

	const warned = withoutLibraryWarnings(() => {
		for (const component of Object.values(sync.parseICS(ics))) {
			if (component?.type !== "VEVENT") {
				continue;
			}
			const { recurrences = {}, ...series } = component;
			// A lone override stands in for a missing series and is among `recurrences` as well.
			const entries: Entry[] = [...new Set(Object.values(recurrences))];
			if (series.recurrenceid === undefined) {
				entries.push(series);
				if (series.uid && series.rrule !== undefined) {
					allSeries.set(series.uid, component);
				}
			}
			for (const entry of entries) {
				const isSeries = entry === series;
				const occurrences = readOccurrences(entry, from, to);
				complete &&= occurrences !== undefined;
				if (occurrences?.length === 0 && series.uid && entry.rrule === undefined && !isCancelled(entry)) {
					elsewhere.add(occurrenceId(series.uid, entry.recurrenceid));
				}
				for (const { start, end } of occurrences ?? []) {
					// Moved and cancelled occurrences are entries of their own.
					if (!isSeries || recurrences[start.toISOString()] === undefined) {
						const title = plainTitle(entry.summary ?? series.summary);
						const original = entry.recurrenceid ?? (series.rrule === undefined ? undefined : start);
						// Without a UID nothing but its content tells whether an event is the same one.
						const id = series.uid ? occurrenceId(series.uid, original) : JSON.stringify([null, title, start, end]);
						events.push({ id, title, start: start.getTime(), end: end.getTime() });
					}
				}
			}
		}
	});
	const listed = new Set(events.map(({ id }) => id));
	const hasElsewhere = (id: string) => !listed.has(id) && (elsewhere.has(id) || isInSeries(id, allSeries));
	return { events, complete: complete && !warned, hasElsewhere };
}

/** Identifies an occurrence by its original start, which a single event does not have. */
function occurrenceId(uid: string, original: Date | undefined): string {
	return JSON.stringify([uid, original]);
}

/** Tells whether a series has an occurrence at its original time. Asked per occurrence, since a series can be endless. */
function isInSeries(id: string, allSeries: Map<string, VEvent>): boolean {
	const [uid, original] = JSON.parse(id) as [string | null, string | null];
	const series = allSeries.get(uid ?? "");
	if (series === undefined || original === null || isCancelled(series)) {
		return false;
	}
	const at = new Date(original);
	const isAt = (date: Date | undefined) => date?.getTime() === at.getTime();
	if (Object.values(series.recurrences ?? {}).some(({ recurrenceid }) => isAt(recurrenceid))) {
		return false;
	}
	let isFound = false;
	withoutLibraryWarnings(() => {
		isFound = expand(series, at, at)?.some(({ start }) => isAt(start)) ?? false;
	});
	return isFound;
}

/** Occurrences of one entry on its own, or `undefined` when it cannot be read. */
function readOccurrences(entry: Entry, from: Date, to: Date): { start: Date; end: Date }[] | undefined {
	if (isCancelled(entry) || entry.datetype === "date") {
		return [];
	}
	// The library keeps an unreadable date as text, reads an unknown zone as local time and ignores RDATE.
	const dates = entry.end === undefined ? [entry.start] : [entry.start, entry.end];
	if (!dates.every((date) => isDate(date) && isKnownZone(date.tz)) || entry.rdate !== undefined) {
		return undefined;
	}
	return expand(entry, from, to);
}

function expand(entry: Entry, from: Date, to: Date): { start: Date; end: Date }[] | undefined {
	try {
		return expandRecurringEvent(entry as VEvent, { from, to, expandOngoing: true, includeOverrides: false });
	} catch {
		return undefined;
	}
}

function isCancelled({ status }: Pick<Entry, "status">): boolean {
	return plainText(status).toUpperCase() === "CANCELLED";
}

/**
 * Runs the parser with its `console.warn` calls muted, because they quote event content, and tells
 * whether it warned about anything other than an outdated revision. The parser runs synchronously,
 * so nobody else's warning is lost.
 */
function withoutLibraryWarnings(run: () => void): boolean {
	const original = console.warn;
	let warned = false;
	console.warn = (message: unknown) => {
		warned ||= !String(message).startsWith("[node-ical] Ignoring older ");
	};
	try {
		run();
	} finally {
		console.warn = original;
	}
	return warned;
}

function isDate(value: unknown): value is DateWithTimeZone {
	return value instanceof Date && !Number.isNaN(value.getTime());
}

const knownZones = new Map<string, boolean>();

function isKnownZone(zone: string | undefined): boolean {
	if (zone === undefined) {
		return true;
	}
	let known = knownZones.get(zone);
	if (known === undefined) {
		try {
			new Intl.DateTimeFormat("en", { timeZone: zone });
			known = true;
		} catch {
			known = false;
		}
		knownZones.set(zone, known);
	}
	return known;
}

/** A property value, which the library wraps in an object when the line has parameters. */
function plainText(value: ParameterValue | undefined): string {
	return String(typeof value === "object" ? value.val : value ?? "");
}

/** One line of text; control characters would make the key's SVG invalid. */
function plainTitle(value: ParameterValue | undefined): string {
	const title = plainText(value).replace(/[\s\u0000-\u001F\u007F\uFFFE\uFFFF]+/g, " ").trim();
	return [...title].slice(0, MAX_TITLE_LENGTH).join("") || "No title";
}
