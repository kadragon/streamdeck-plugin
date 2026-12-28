import type { CalendarEvent } from "./events";
import type { CalendarReading } from "./feed";

/** From this long before its start, an event turns amber and replaces a running one. */
const SOON_MS = 10 * 60_000;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** What the key shows. `old` marks an event read before the latest failure or too long ago. */
export type CalendarFace =
	| { state: "setup" | "invalid" | "loading" | "failed" | "none" }
	| { state: "upcoming" | "soon" | "running"; title: string; time: string; detail: string; old: boolean };

/**
 * Turns what is known about a calendar into a face.
 *
 * "No events" is claimed only for content that is complete, current and followed by no failure.
 */
export function calendarFace({ content, old, failed }: CalendarReading, now: number): CalendarFace {
	const chosen = content && chooseEvent(content.events, now);
	if (chosen === undefined) {
		if (failed || content?.complete === false) {
			return { state: "failed" };
		}
		return { state: content === undefined || old ? "loading" : "none" };
	}

	const { title, start, end } = chosen;
	const isOld = old || failed;
	if (start <= now) {
		return { state: "running", title, time: "NOW", detail: `ends ${formatEnd(end, now)}`, old: isOld };
	}
	return {
		state: start - now <= SOON_MS ? "soon" : "upcoming",
		title,
		time: formatTime(start),
		detail: `in ${formatRemaining(start - now)}`,
		old: isOld
	};
}

/**
 * Picks the one event of today's local calendar day to show.
 *
 * A running event is shown until the next one is ten minutes away; that one then takes over, because
 * it is what the user has to act on. Of several running events the one that started last wins, so an
 * event spanning days does not hide the meeting inside it; of several starting together, the shortest.
 */
export function chooseEvent(events: CalendarEvent[], now: number): CalendarEvent | undefined {
	const today = new Date(now);
	const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1).getTime();
	const [next] = events.filter(({ start }) => start > now && start < tomorrow).sort((a, b) => a.start - b.start || a.end - b.end);
	const [running] = events.filter(({ start, end }) => start <= now && end > now).sort((a, b) => b.start - a.start || a.end - b.end);
	return next !== undefined && next.start - now <= SOON_MS ? next : running ?? next;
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
