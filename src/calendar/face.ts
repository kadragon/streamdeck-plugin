import type { CalendarEvent } from "./events";
import type { CalendarReading } from "./feed";

/** One configured calendar: what is known about it, or that its address cannot be used. */
export type CalendarSource = CalendarReading | "invalid";

/** From this long before its start, an event turns amber and replaces a running one. */
const SOON_MS = 10 * 60_000;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/**
 * What the key shows. `old` marks an event chosen while a calendar was not read or not up to date.
 * `overlaps` is a proven overlap only, so `false` does not mean that the time is free.
 */
export type CalendarFace =
	| { state: "setup" | "invalid" | "loading" | "failed" | "none" }
	| { state: "upcoming" | "soon" | "running"; title: string; time: string; detail: string; old: boolean; overlaps: boolean };

/**
 * Turns what is known about the calendars of a key into a face.
 *
 * "No events" is claimed only when the content of every calendar is complete, current and followed by
 * no failure.
 */
export function calendarFace(sources: CalendarSource[], now: number): CalendarFace {
	if (sources.length === 0) {
		return { state: "setup" };
	}
	const readings = sources.filter((source) => source !== "invalid");
	const hasInvalid = readings.length < sources.length;
	const events = mergeEvents(readings);
	const chosen = chooseEvent(events, now);
	if (chosen === undefined) {
		if (readings.some(({ content, failed }) => failed || content?.complete === false)) {
			return { state: "failed" };
		}
		if (readings.some(({ content, old }) => content === undefined || old)) {
			return { state: "loading" };
		}
		return { state: hasInvalid ? "invalid" : "none" };
	}

	const { title, start, end } = chosen;
	const isOld = hasInvalid || readings.some((reading) => !isCurrent(reading));
	const overlaps = !isOld && readings.every(({ content }) => content?.complete) && hasOverlap(chosen, events, readings, now);
	if (start <= now) {
		return { state: "running", title, time: "NOW", detail: `ends ${formatEnd(end, now)}`, old: isOld, overlaps };
	}
	return {
		state: start - now <= SOON_MS ? "soon" : "upcoming",
		title,
		time: formatTime(start),
		detail: `in ${formatRemaining(start - now)}`,
		old: isOld,
		overlaps
	};
}

function isCurrent({ content, old, failed }: CalendarReading): boolean {
	return content !== undefined && !old && !failed;
}

/**
 * Events of all calendars, without the outdated copies of an event that a current calendar has as well:
 * it may have moved since. Copies in current calendars all stay, since nothing tells which one lags, and
 * dropping the right one could hide the event. Only one event is ever shown.
 */
function mergeEvents(readings: CalendarReading[]): CalendarEvent[] {
	const eventsOf = (some: CalendarReading[]) => some.flatMap(({ content }) => content?.events ?? []);
	const current = eventsOf(readings.filter(isCurrent));
	const known = new Set(current.map(({ id }) => id));
	return [...current, ...eventsOf(readings.filter((reading) => !isCurrent(reading))).filter(({ id }) => !known.has(id))];
}

/**
 * Picks the one event of today's local calendar day to show.
 *
 * A running event is shown until the next one is ten minutes away; that one then takes over, because
 * it is what the user has to act on. Of several running events the one that started last wins, so an
 * event spanning days does not hide the meeting inside it; of several starting together, the shortest.
 */
export function chooseEvent(events: CalendarEvent[], now: number): CalendarEvent | undefined {
	const tomorrow = startOfTomorrow(now);
	const [next] = events.filter(({ start }) => start > now && start < tomorrow).sort((a, b) => a.start - b.start || a.end - b.end);
	const [running] = events.filter(({ start, end }) => start <= now && end > now).sort((a, b) => b.start - a.start || a.end - b.end);
	return next !== undefined && next.start - now <= SOON_MS ? next : running ?? next;
}

/**
 * Tells whether another event shares time with the chosen one in what is left of today. Copies do not
 * count: they share the UID or, when copied by hand, the title and times. Another event whose copies
 * disagree about the time counts only when all of them overlap, since nothing tells which one lags; a
 * copy outside the period read, or an all-day one, does not.
 */
function hasOverlap(chosen: CalendarEvent, events: CalendarEvent[], readings: CalendarReading[], now: number): boolean {
	const from = Math.max(chosen.start, now);
	const to = Math.min(chosen.end, startOfTomorrow(now));
	const isCopy = ({ id, title, start, end }: CalendarEvent) =>
		id === chosen.id || (title === chosen.title && start === chosen.start && end === chosen.end);
	const sharesTime = ({ start, end }: CalendarEvent) => Math.max(start, from) < Math.min(end, to);
	return events.some((event) => !isCopy(event) && sharesTime(event)
		&& events.every((copy) => copy.id !== event.id || sharesTime(copy))
		&& !readings.some(({ content }) => content?.hasElsewhere(event.id)));
}

function startOfTomorrow(now: number): number {
	const today = new Date(now);
	return new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1).getTime();
}

function formatTime(time: number): string {
	const date = new Date(time);
	return `${date.getHours()}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** An end a day or more away needs its date, since a time alone would read as today's. */
function formatEnd(end: number, now: number): string {
	const date = new Date(end);
	return end - now < DAY_MS ? formatTime(end) : `${date.getMonth() + 1}/${date.getDate()}`;
}

/** Rounds up, so an event is never closer than the key says. */
function formatRemaining(remaining: number): string {
	const minutes = Math.ceil(remaining / MINUTE_MS);
	return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
