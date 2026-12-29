import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";

import { streamDeck, type DidReceiveSettingsEvent, type WillAppearEvent, type WillDisappearEvent } from "@elgato/streamdeck";
import { fetch as undiciFetch } from "undici";

import { NextEvent } from "../src/actions/next-event";
import { parseCalendarUrl } from "../src/calendar/address";
import { readCalendar } from "../src/calendar/events";
import { calendarFace, chooseEvent, type CalendarSource } from "../src/calendar/face";
import { fetchCalendar, type CalendarFetch } from "../src/calendar/fetch";
import { renderCalendar } from "../src/render";

// "Today" is a local day, so the fixtures need a fixed local zone.
process.env.TZ = "Asia/Seoul";

const SECRET = "private-0123456789abcdef";
const ADDRESS = `https://calendar.google.com/calendar/ical/someone%40example.com/${SECRET}/basic.ics`;
const OTHER = ADDRESS.replace("someone", "another");
const MINUTE = 60_000;

/** A moment on the fixture day, Wednesday 2026-03-11, in Seoul. */
const at = (time: string, day = 11): number => Date.parse(`2026-03-${String(day).padStart(2, "0")}T${time}:00+09:00`);

const calendar = (...lines: string[]): string => ["BEGIN:VCALENDAR", "VERSION:2.0", ...lines, "END:VCALENDAR", ""].join("\r\n");
let uid = 0;
const vevent = (title: string, ...lines: string[]): string[] => [
	"BEGIN:VEVENT", ...(lines.some((line) => line.startsWith("UID:")) ? [] : [`UID:${uid += 1}@example.com`]), ...lines, `SUMMARY:${title}`, "END:VEVENT"
];
const seoul = (title: string, start: string, end: string, ...lines: string[]): string[] =>
	vevent(title, `DTSTART;TZID=Asia/Seoul:${start}`, `DTEND;TZID=Asia/Seoul:${end}`, ...lines);

/** Titles and local start times read for the fixture day. */
function read(...lines: string[]): string[] {
	const content = readCalendar(calendar(...lines), new Date(at("00:00")), new Date(at("23:59")));
	assert.equal(content?.complete, true);
	return content.events.sort((a, b) => a.start - b.start)
		.map(({ title, start }) => `${title} ${new Date(start).toTimeString().slice(0, 5)}`);
}

test("only https addresses on the calendar host are accepted", () => {
	assert.equal(parseCalendarUrl(ADDRESS)?.href, ADDRESS);
	for (const entered of [
		"", "calendar.google.com/calendar/ical/x/basic.ics", ADDRESS.replace("https", "http"), ADDRESS.replace("https", "webcal"),
		"https://calendar.google.com.example.com/basic.ics", "https://example.com/calendar.google.com/basic.ics",
		"https://calendar.google.com:8443/basic.ics", "https://user:secret@calendar.google.com/basic.ics", "https://calendar.google.com@example.com/"
	]) {
		assert.equal(parseCalendarUrl(entered), undefined, entered);
	}
});

test("recurring events honour exclusions and moved or cancelled occurrences", () => {
	const weekly = "RRULE:FREQ=WEEKLY;BYDAY=WE";
	assert.deepEqual(read(...seoul("Weekly", "20250101T100000", "20250101T110000", weekly)), ["Weekly 10:00"]);
	assert.deepEqual(read(...seoul("Ended", "20250101T100000", "20250101T110000", `${weekly};UNTIL=20260304T010000Z`)), []);
	assert.deepEqual(read(...seoul("Excluded", "20250101T100000", "20250101T110000", weekly, "EXDATE;TZID=Asia/Seoul:20260304T100000,20260311T100000")), []);

	const id = "UID:series@example.com";
	const series = seoul("Series", "20250101T100000", "20250101T110000", weekly, id);
	const occurrence = "RECURRENCE-ID;TZID=Asia/Seoul:20260311T100000";
	assert.deepEqual(read(...series, ...seoul("Later", "20260311T150000", "20260311T160000", occurrence, id)), ["Later 15:00"]);
	assert.deepEqual(read(...series, ...seoul("Away", "20260312T150000", "20260312T160000", occurrence, id)), []);
	assert.deepEqual(read(...series, ...seoul("Series", "20260311T100000", "20260311T110000", occurrence, id, "STATUS:CANCELLED")), []);
	// An occurrence of another day moved to this one, listed before its series.
	assert.deepEqual(read(...seoul("Early", "20260311T080000", "20260311T090000", "RECURRENCE-ID:20260318T010000Z", id), ...series), ["Early 08:00", "Series 10:00"]);
	// One occurrence of an all-day series given a time, and the reverse.
	const allDay = vevent("Day", "DTSTART;VALUE=DATE:20260304", "DTEND;VALUE=DATE:20260305", weekly, id);
	assert.deepEqual(read(...allDay, ...seoul("Timed", "20260311T130000", "20260311T140000", "RECURRENCE-ID;VALUE=DATE:20260311", id)), ["Timed 13:00"]);
	assert.deepEqual(read(...series, ...vevent("Day", "DTSTART;VALUE=DATE:20260311", "DTEND;VALUE=DATE:20260312", occurrence, id)), []);
});

test("time zones follow the event, across a daylight saving change", () => {
	const newYork = (title: string, day: string, ...lines: string[]) =>
		vevent(title, `DTSTART;TZID=America/New_York:${day}T200000`, `DTEND;TZID=America/New_York:${day}T210000`, ...lines);
	// New York moved to daylight time on 2026-03-08, so 20:00 there is 09:00 in Seoul, not 10:00 as in winter.
	assert.deepEqual(read(...newYork("Weekly", "20260106", "RRULE:FREQ=WEEKLY;BYDAY=TU")), ["Weekly 09:00"]);
	assert.deepEqual(read(...newYork("Once", "20260310")), ["Once 09:00"]);
	assert.deepEqual(read(...vevent("Utc", "DTSTART:20260311T050000Z", "DTEND:20260311T060000Z")), ["Utc 14:00"]);
	assert.deepEqual(read(...vevent("Floating", "DTSTART:20260311T050000", "DTEND:20260311T060000")), ["Floating 05:00"]);
});

test("all-day and cancelled events are left out and titles become one plain line", () => {
	assert.deepEqual(read(
		...vevent("Holiday", "DTSTART;VALUE=DATE:20260311", "DTEND;VALUE=DATE:20260312"),
		...seoul("Cancelled", "20260311T100000", "20260311T110000", "STATUS:CANCELLED"),
		...seoul("주간 회의\\, 1부\\n\u0007둘째 줄", "20260311T110000", "20260311T120000")
	), ["주간 회의, 1부 둘째 줄 11:00"]);
	assert.deepEqual(read(...seoul("😀".repeat(50_000), "20260311T110000", "20260311T120000")), [`${"😀".repeat(100)} 11:00`]);
	assert.deepEqual(read(...seoul("", "20260311T110000", "20260311T120000")), ["No title 11:00"]);
});

test("text that is not a whole calendar is refused and unreadable entries are reported without their content", (context) => {
	const warn = context.mock.method(console, "warn", () => {});
	const from = new Date(at("00:00"));
	const to = new Date(at("23:59"));
	for (const text of ["", "<!DOCTYPE html><title>Sign in</title>", calendar(...seoul("Cut", "20260311T100000", "20260311T110000")).slice(0, -20),
		// The parser throws on a repeated start.
		calendar(...vevent("Twice", "DTSTART:20260311T010000Z", "DTSTART:20260311T020000Z"))]) {
		assert.equal(readCalendar(text, from, to), undefined, text);
	}
	const start = "DTSTART:20260311T010000Z";
	for (const lines of [["DTSTART:soon"], [start, "RRULE:FREQ=SOMETIMES"], [start, "RDATE:20260312T010000Z"], ["DTSTART;TZID=Nowhere/Special:20260311T010000"],
		[start, "DTEND;TZID=Nowhere/Special:20260311T120000"]]) {
		const good = seoul("Good", "20260311T200000", "20260311T210000");
		const content = readCalendar(calendar(...vevent("Hidden", ...lines), ...good), from, to);
		assert.equal(content?.complete, false, lines.join());
		assert.ok(content.events.some(({ title }) => title === "Good"));
	}
	assert.equal(warn.mock.callCount(), 0);
});

test("the next event wins from ten minutes before its start, a running one until then", () => {
	const event = (title: string, start: number, end: number) => ({ id: title, title, start, end });
	const morning = event("Morning", at("10:00"), at("11:00"));
	const next = event("Next", at("10:40"), at("11:30"));
	const trip = event("Trip", at("09:00", 9), at("18:00", 13));
	const pick = (time: string, ...events: ReturnType<typeof event>[]) => chooseEvent(events, at(time))?.title;

	assert.equal(pick("09:00", next, morning), "Morning");
	assert.equal(pick("10:00", next, morning), "Morning");
	assert.equal(pick("10:29", next, morning), "Morning");
	assert.equal(pick("10:30", next, morning), "Next");
	assert.equal(pick("10:45", morning, next), "Next");
	assert.equal(pick("11:30", morning, next), undefined);
	assert.equal(pick("10:15", trip, morning), "Morning");
	assert.equal(pick("12:00", trip, morning), "Trip");
	assert.equal(pick("09:00", event("Long", at("10:00"), at("12:00")), morning), "Morning");
	// Tomorrow's events wait for tomorrow, even when they are minutes away.
	assert.equal(pick("23:55", event("Tomorrow", at("00:01", 12), at("01:00", 12))), undefined);
});

test("faces show the start and time left, turn amber at ten minutes and show the end while running", () => {
	const events = [{ id: "review", title: "Review", start: at("14:00"), end: at("15:30") }];
	const face = (now: number, state: object = {}) => calendarFace([{ content: { events, complete: true, hasElsewhere: () => false }, old: false, failed: false, ...state }], now);

	assert.deepEqual(face(at("11:35")), { state: "upcoming", title: "Review", time: "14:00", detail: "in 2h 25m", old: false, overlaps: false });
	assert.deepEqual(face(at("13:50") - 1), { state: "upcoming", title: "Review", time: "14:00", detail: "in 11m", old: false, overlaps: false });
	assert.deepEqual(face(at("13:50")), { state: "soon", title: "Review", time: "14:00", detail: "in 10m", old: false, overlaps: false });
	assert.deepEqual(face(at("14:00")), { state: "running", title: "Review", time: "NOW", detail: "ends 15:30", old: false, overlaps: false });
	assert.deepEqual(face(at("15:30")), { state: "none" });

	// Only complete, current content after a successful fetch may say that nothing is left.
	assert.deepEqual(face(at("15:30"), { failed: true }), { state: "failed" });
	assert.deepEqual(face(at("15:30"), { content: { events, complete: false, hasElsewhere: () => false } }), { state: "failed" });
	assert.deepEqual(face(at("15:30"), { old: true }), { state: "loading" });
	assert.deepEqual(face(at("15:30"), { content: undefined }), { state: "loading" });
	assert.deepEqual(face(at("15:30"), { content: undefined, failed: true }), { state: "failed" });
	assert.equal((face(at("13:50"), { failed: true }) as { old: boolean }).old, true);
});

test("several calendars share one face, and only all of them together prove a free day", () => {
	const now = at("09:00");
	const event = (title: string, start: string, end: string, id = title) => ({ id, title, start: at(start), end: at(end) });
	const reading = (events: ReturnType<typeof event>[], state: object = {}) =>
		({ content: { events, complete: true, hasElsewhere: () => false }, old: false, failed: false, ...state });
	const face = (...sources: CalendarSource[]) => {
		const { title, old, state } = { title: undefined, old: undefined, ...calendarFace(sources, now) };
		return title === undefined ? state : `${title}${old ? " (old)" : ""}`;
	};
	const later = reading([event("Later", "11:00", "12:00")]);
	const sooner = reading([event("Sooner", "10:00", "11:00")]);
	const free = reading([]);
	const failed = { old: false, failed: true };
	const loading = { old: false, failed: false };

	assert.equal(face(), "setup");
	assert.equal(face(later, sooner), "Sooner");
	assert.equal(face(later, free), "Later");
	for (const unread of [failed, loading, "invalid", { ...free, failed: true }, { ...free, old: true }] as const) {
		assert.equal(face(later, unread), "Later (old)");
		assert.equal(face(unread, later), "Later (old)");
	}

	assert.equal(face(free, free), "none");
	assert.equal(face(free, failed), "failed");
	assert.equal(face(free, reading([], { content: { events: [], complete: false, hasElsewhere: () => false } })), "failed");
	assert.equal(face(free, loading), "loading");
	assert.equal(face(free, "invalid"), "invalid");
	assert.equal(face(failed, "invalid"), "failed");

	// A copy from a calendar that is not up to date does not bring back the time before a move.
	const before = reading([event("Sync", "10:00", "11:00", "sync")], { failed: true });
	const moved = reading([event("Sync", "15:00", "16:00", "sync")]);
	assert.equal(face(before, moved, later), "Later (old)");
	// Of two current copies either may lag behind, so neither may hide the event of today.
	const tomorrow = reading([{ ...event("Sync", "10:00", "11:00", "sync"), start: at("10:00", 12), end: at("11:00", 12) }]);
	assert.equal(face(tomorrow, moved), "Sync");
	assert.equal(face(moved, tomorrow), "Sync");
});

test("an overlap is claimed only for different events sharing time in what is left of today, with every calendar read", () => {
	const event = (title: string, start: number, end: number, id = title) => ({ id, title, start, end });
	const reading = (events: ReturnType<typeof event>[], state: object = {}) =>
		({ content: { events, complete: true, hasElsewhere: () => false }, old: false, failed: false, ...state });
	const overlaps = (now: number, ...sources: CalendarSource[]) => (calendarFace(sources, now) as { overlaps?: boolean }).overlaps;
	const meeting = event("Meeting", at("16:00"), at("16:30"));
	const errand = event("Errand", at("16:20"), at("17:00"));
	const now = at("15:00");

	assert.equal(overlaps(now, reading([meeting]), reading([errand])), true);
	assert.equal(overlaps(now, reading([errand, meeting])), true);
	assert.equal(overlaps(at("16:25"), reading([meeting]), reading([errand])), true);
	assert.equal(overlaps(at("16:30"), reading([meeting]), reading([errand])), false);

	for (const other of [
		event("Before", at("15:30"), at("16:00")), event("After", at("16:30"), at("17:00")), event("Moment", at("16:10"), at("16:10")),
		// Copies: an invitation with the same UID, and one copied by hand, which gets a UID of its own.
		event("Busy", meeting.start, meeting.end, meeting.id), event("Meeting", meeting.start, meeting.end, "copy")
	]) {
		assert.equal(overlaps(at("15:55"), reading([meeting]), reading([other])), false, other.title);
	}
	assert.equal(overlaps(now, reading([meeting]), reading([event("Same time", meeting.start, meeting.end)])), true);
	// Of two current copies either may lag behind, so only one of them overlapping proves nothing.
	assert.equal(overlaps(now, reading([meeting]), reading([errand]), reading([event("Errand", at("18:00"), at("18:40"))])), false);

	// Only what is left of today counts.
	const night = event("Night", at("23:00"), at("02:00", 12));
	assert.equal(overlaps(now, reading([night]), reading([event("Tomorrow", at("00:30", 12), at("01:00", 12))])), false);
	assert.equal(overlaps(now, reading([night]), reading([event("Today", at("23:50"), at("01:00", 12))])), true);
	assert.equal(overlaps(at("12:00"), reading([event("Day", at("09:00"), at("18:00"))]), reading([event("Past", at("10:00"), at("11:00"))])), false);

	const both = [meeting, errand];
	for (const unread of [reading(both, { old: true }), reading(both, { failed: true }), reading(both, { content: { events: both, complete: false, hasElsewhere: () => false } }),
		{ old: false, failed: false }, { old: false, failed: true }, "invalid"] as const) {
		assert.equal(overlaps(now, reading(both), unread), false);
	}
});

test("an overlap is not claimed when an up-to-date calendar has the other event outside the read period", (context) => {
	const warn = context.mock.method(console, "warn", () => {});
	const now = at("15:00");
	const source = (...lines: string[]): CalendarSource =>
		({ content: readCalendar(calendar(...lines), new Date(now), new Date(now + 48 * 60 * MINUTE)), old: false, failed: false });
	const meeting = seoul("Meeting", "20260311T160000", "20260311T163000");
	const overlaps = (first: string[], second: string[]) => {
		const face = calendarFace([source(...meeting, ...first), source(...second)], now) as { title: string; overlaps: boolean };
		assert.equal(face.title, "Meeting");
		return face.overlaps;
	};
	const id = "UID:other@example.com";
	const today = ["20260311T162000", "20260311T170000"] as const;
	const errand = seoul("Errand", ...today, id);

	assert.equal(overlaps(errand, []), true);
	assert.equal(overlaps(errand, errand), true);
	assert.equal(overlaps(errand, seoul("Unrelated", "20260318T162000", "20260318T170000")), true);
	assert.equal(overlaps(errand, seoul("Errand", "20260318T162000", "20260318T170000", id)), false);
	assert.equal(overlaps(errand, seoul("Errand", "20260311T090000", "20260311T093000", id)), false);
	assert.equal(overlaps(errand, vevent("Errand", "DTSTART;VALUE=DATE:20260318", "DTEND;VALUE=DATE:20260319", id)), false);

	// Recurring events are compared by occurrence.
	const weekly = "RRULE:FREQ=WEEKLY;BYDAY=WE";
	const series = seoul("Errand", "20260304T162000", "20260304T170000", weekly, id);
	const original = (day: string) => `RECURRENCE-ID;TZID=Asia/Seoul:202603${day}T162000`;
	assert.equal(overlaps(series, series), true);
	assert.equal(overlaps(series, [...series, ...seoul("Errand", "20260320T162000", "20260320T170000", original("11"), id)]), false);
	assert.equal(overlaps(series, [...series, ...seoul("Errand", "20260320T162000", "20260320T170000", original("18"), id)]), true);

	// The occurrence of next week was moved to today in one calendar, while the other still has it next week.
	const early = seoul("Errand", ...today, original("18"), id);
	const later = seoul("Errand", "20260318T162000", "20260318T170000", weekly, id);
	assert.equal(overlaps(early, later), false);
	assert.equal(overlaps(early, [...later, ...early]), true);
	assert.equal(overlaps(early, seoul("Errand", "20260318T162000", "20260318T170000", weekly, "EXDATE;TZID=Asia/Seoul:20260318T162000", id)), true);
	assert.equal(overlaps(early, seoul("Errand", "20260325T162000", "20260325T170000", weekly, id)), true);

	const earlyDay = seoul("Errand", ...today, "RECURRENCE-ID;VALUE=DATE:20260318", id);
	assert.equal(overlaps(earlyDay, vevent("Errand", "DTSTART;VALUE=DATE:20260318", "DTEND;VALUE=DATE:20260319", weekly, id)), false);
	assert.equal(warn.mock.callCount(), 0);
});

test("copies of an event are recognised by UID and occurrence, others stay apart", () => {
	const ids = (...lines: string[]) => readCalendar(calendar(...lines), new Date(at("00:00")), new Date(at("23:59")))!.events.map(({ id }) => id);
	const series = seoul("Series", "20250101T100000", "20250101T110000", "RRULE:FREQ=WEEKLY;BYDAY=WE", "UID:s@example.com");
	const moved = seoul("Series", "20260311T150000", "20260311T160000", "RECURRENCE-ID;TZID=Asia/Seoul:20260311T100000", "UID:s@example.com");
	assert.equal(ids(...series).length, 1);
	assert.deepEqual(ids(...series, ...moved), ids(...series));
	// Someone invited to one occurrence only has no series.
	assert.deepEqual(ids(...moved), ids(...series));

	assert.deepEqual(ids(...seoul("Once", "20260311T100000", "20260311T110000", "UID:o@example.com")),
		ids(...seoul("Busy", "20260311T130000", "20260311T140000", "UID:o@example.com")));
	assert.equal(new Set(ids(...seoul("A", "20260311T100000", "20260311T110000", "UID:"), ...seoul("B", "20260311T100000", "20260311T110000", "UID:"))).size, 2);
});

const svg = (image: string): string => decodeURIComponent(image.slice(image.indexOf(",") + 1));

test("titles are escaped, wrapped and cut to the key", () => {
	const lines = (title: string) => [...svg(renderCalendar({ state: "upcoming", title, time: "9:00", detail: "in 5m", old: false, overlaps: false }))
		.matchAll(/fill="#F2F4F7" font-size="(\d+)">([^<]*)</g)].map((match) => match.slice(1).join(" "));
	assert.deepEqual(lines("A <b> & c"), ["27 A &lt;b&gt; &amp; c"]);
	assert.deepEqual(lines("주간 업무 회의"), ["27 주간 업무", "27 회의"]);
	assert.deepEqual(lines("Interview"), ["21 Interview"]);
	assert.deepEqual(lines("업무보고검토회의"), ["27 업무보고", "27 검토회의"]);
	assert.deepEqual(lines("상반기 신규 사업 추진 계획 검토"), ["21 상반기 신규", "21 사업 추진", "21 계획 검토"]);
	assert.deepEqual(lines("가".repeat(40)), ["21 가가가가가가", "21 가가가가가가", "21 가가가가가…"]);
});

test("a download is bounded, stays on the host and never reports the address", async () => {
	const seen: http.IncomingMessage[] = [];
	const server = http.createServer((request, response) => {
		seen.push(request);
		const redirect = (location: string) => response.writeHead(302, { location }).end();
		switch (new URL(request.url!, ADDRESS).pathname) {
			case "/ok": response.writeHead(200).end("feed 일정"); break;
			case "/moved": redirect("/ok"); break;
			case "/loop": redirect("/loop"); break;
			case "/sign-in": redirect("https://accounts.example.com/ok"); break;
			case "/large": response.writeHead(200).end("x".repeat(5000)); break;
			case "/hang": response.writeHead(200).write("x"); break;
			case "/reset": request.socket.destroy(); break;
			default: response.writeHead(404).end();
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const requested: string[] = [];
	const fetchImpl = ((input: URL, init: object) => {
		requested.push(input.host);
		return undiciFetch(new URL(input.pathname, local), { ...init, dispatcher: undefined });
	}) as typeof undiciFetch;
	const load = (path: string, options = {}) => fetchCalendar(`https://calendar.google.com${path}?${SECRET}`, { fetchImpl, ...options });

	try {
		assert.deepEqual(await load("/ok"), { ok: true, ics: "feed 일정" });
		assert.equal(seen[0]?.headers.cookie, undefined);
		assert.deepEqual(await load("/moved"), { ok: true, ics: "feed 일정" });
		assert.deepEqual(await load("/sign-in"), { ok: false, reason: "address or redirect outside the calendar host" });
		assert.deepEqual(await load("/loop"), { ok: false, reason: "too many redirects" });
		assert.deepEqual(await load("/missing"), { ok: false, reason: "HTTP 404" });
		assert.deepEqual(await load("/large", { maxBytes: 4999 }), { ok: false, reason: "larger than 4999 bytes" });
		assert.equal((await load("/large", { maxBytes: 5000 })).ok, true);
		assert.deepEqual(await load("/hang", { timeoutMs: 200 }), { ok: false, reason: "timed out" });
		assert.deepEqual(await load("/reset"), { ok: false, reason: "UND_ERR_SOCKET" });
		const quoting = async () => { throw new TypeError("fetch failed", { cause: new Error(`cannot reach ${ADDRESS}`) }); };
		assert.deepEqual(await load("/ok", { fetchImpl: quoting }), { ok: false, reason: "request failed" });

		requested.length = 0;
		assert.equal((await fetchCalendar("https://example.com/ok", { fetchImpl })).ok, false);
		assert.deepEqual(requested, []);
	} finally {
		server.closeAllConnections();
		server.close();
	}
});

/** As the inspector saves them; without further calendars, as versions with a single one did. */
const settings = (url: string | undefined, more: string[]) => more.length === 0 ? { url } : { url, name: "", more: more.map((entry) => ({ url: entry, name: "Private name" })) };

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Drives the action with fake timers, a settable clock and a scripted answer per address. */
function harness(context: TestContext, startTime: string) {
	context.mock.timers.enable({ apis: ["setInterval"] });
	const logged: string[] = [];
	for (const level of ["warn", "error", "info"] as const) {
		context.mock.method(streamDeck.logger, level, (...data: unknown[]) => { logged.push(data.map(String).join(" ")); });
	}
	const opened: string[] = [];
	const requests: string[] = [];
	const answers = new Map<string, CalendarFetch | Promise<CalendarFetch>>();
	let clock = at(startTime);
	const action = new NextEvent(async (address) => {
		requests.push(address);
		return answers.get(address) ?? { ok: false, reason: "HTTP 404" };
	}, async (url) => { opened.push(url); }, () => clock);

	function key(id: string) {
		const target = { id, face: "", draws: 0, isKey: () => true, setTitle: async () => {},
			setImage: async (image: string) => { target.face = svg(image); target.draws += 1; } };
		return target;
	}
	const visible: ReturnType<typeof key>[] = [];
	Object.defineProperty(action, "actions", { get: () => visible });
	return {
		action, answers, logged, opened, requests,
		feed: (...lines: string[]) => answers.set(ADDRESS, { ok: true, ics: calendar(...lines) }),
		async show(id: string, url?: string, ...more: string[]) {
			const target = key(id);
			visible.push(target);
			await action.onWillAppear({ action: target, payload: { settings: settings(url, more) } } as unknown as WillAppearEvent<{ url?: string }>);
			await flush();
			return target;
		},
		hide(target: ReturnType<typeof key>) {
			visible.splice(visible.indexOf(target), 1);
			action.onWillDisappear({ action: target } as unknown as WillDisappearEvent<{ url?: string }>);
		},
		async edit(target: ReturnType<typeof key>, url: string, ...more: string[]) {
			action.onDidReceiveSettings({ action: target, payload: { settings: settings(url, more) } } as unknown as DidReceiveSettingsEvent<{ url?: string }>);
			await flush();
		},
		async advance(ms: number) {
			for (let left = ms; left > 0; left -= 5000) {
				clock += 5000;
				context.mock.timers.tick(5000);
				await flush();
			}
		},
		async sleep(ms: number) {
			clock += ms;
			action.refreshAfterWake();
			await flush();
		}
	};
}

test("a key without a usable address asks for one and requests nothing; a press opens the calendar", async (context) => {
	const { action, edit, feed, opened, requests, show } = harness(context, "09:00");
	const target = await show("a");
	assert.match(target.face, />SET UP</);
	await edit(target, "https://example.com/basic.ics");
	assert.match(target.face, />URL\?</);
	assert.deepEqual(requests, []);
	await action.onKeyDown();
	assert.deepEqual(opened, ["https://calendar.google.com/"]);

	feed();
	await edit(target, ` ${ADDRESS} `);
	assert.deepEqual(requests, [ADDRESS]);
	assert.match(target.face, />NO EVENTS</);
});

test("keys share one fetch per five minutes, count down in between and pause while hidden", async (context) => {
	const { advance, answers, feed, hide, requests, show } = harness(context, "09:00");
	feed(...seoul("Review", "20260311T091500", "20260311T100000"));
	answers.set(OTHER, { ok: true, ics: calendar() });
	const first = await show("a", ADDRESS);
	const second = await show("b", ADDRESS);
	const other = await show("c", OTHER);
	assert.deepEqual(requests, [ADDRESS, OTHER]);
	assert.match(first.face, />Review<[^]*>in 15m</);
	assert.match(other.face, />NO EVENTS</);

	const draws = second.draws;
	await advance(4 * MINUTE);
	assert.match(second.face, />in 11m</);
	assert.equal(second.draws, draws + 4);
	assert.equal(requests.length, 2);
	await advance(MINUTE);
	assert.match(second.face, /#FFB84D[^]*>in 10m</);
	assert.equal(requests.length, 4);

	for (const target of [first, second, other]) {
		hide(target);
	}
	await advance(30 * MINUTE);
	assert.equal(requests.length, 4);
	await show("a", ADDRESS);
	assert.equal(requests.length, 5);
});

test("a failure keeps the last events marked as old and never claims a free day", async (context) => {
	const { advance, answers, feed, logged, show } = harness(context, "09:00");
	const target = await show("a", ADDRESS);
	assert.match(target.face, />ERROR</);
	assert.deepEqual(logged, ["calendar 1 not up to date: HTTP 404"]);

	feed(...seoul("Review", "20260311T091500", "20260311T100000"));
	await advance(MINUTE);
	assert.match(target.face, />Review</);
	assert.doesNotMatch(target.face, /<circle/);

	answers.set(ADDRESS, { ok: true, ics: calendar(...vevent("Review", "DTSTART:20260311T010000Z", "DTSTART:20260311T020000Z")) });
	await advance(5 * MINUTE);
	assert.match(target.face, /<circle[^]*>Review</);
	answers.set(ADDRESS, { ok: true, ics: `<html>${SECRET} Review</html>` });
	await advance(MINUTE);
	assert.match(target.face, /<circle[^]*>Review</);
	await advance(60 * MINUTE);
	assert.match(target.face, />ERROR</);
	assert.deepEqual(logged.slice(1), ["calendar 1 not up to date: the response is not a calendar"]);
	assert.doesNotMatch(logged.join(), new RegExp(`${SECRET}|Review|example\\.com`));

	feed();
	await advance(5 * MINUTE);
	assert.match(target.face, />NO EVENTS</);
});

test("waking fetches at once, marks what is shown as old and ignores the fetch from before the sleep", async (context) => {
	const { advance, answers, feed, requests, show, sleep } = harness(context, "09:00");
	feed(...seoul("Review", "20260311T170000", "20260311T180000"));
	const target = await show("a", ADDRESS);

	let finishOld = (_: CalendarFetch) => {};
	answers.set(ADDRESS, new Promise((resolve) => { finishOld = resolve; }));
	await advance(5 * MINUTE);
	let finishNew = (_: CalendarFetch) => {};
	answers.set(ADDRESS, new Promise((resolve) => { finishNew = resolve; }));
	await sleep(120 * MINUTE);
	assert.equal(requests.length, 3);
	assert.match(target.face, /<circle[^]*>Review</);

	finishOld({ ok: true, ics: calendar() });
	await flush();
	assert.match(target.face, />Review</);
	finishNew({ ok: true, ics: calendar(...seoul("Moved", "20260311T190000", "20260311T200000")) });
	await flush();
	assert.match(target.face, />Moved</);
	assert.doesNotMatch(target.face, /<circle/);

	// However short the sleep, what was read before it is not current.
	answers.set(ADDRESS, new Promise(() => {}));
	await sleep(MINUTE);
	assert.match(target.face, /<circle[^]*>Moved</);
});

test("a key reads all its calendars, and a calendar that fails is logged by its position", async (context) => {
	const { advance, answers, edit, feed, hide, logged, requests, show } = harness(context, "09:00");
	const review = seoul("Review", "20260311T110000", "20260311T120000", "UID:review@example.com");
	feed(...review);
	answers.set(OTHER, { ok: true, ics: calendar(...review, ...seoul("Standup", "20260311T100000", "20260311T103000")) });

	// The address of the version with a single calendar, then others added and removed around it.
	const target = await show("a", ADDRESS);
	assert.match(target.face, />Review</);
	await edit(target, ADDRESS, "", OTHER, OTHER);
	assert.match(target.face, />Standup</);
	assert.doesNotMatch(target.face, /<circle/);
	assert.deepEqual(requests, [ADDRESS, OTHER]);

	answers.set(OTHER, { ok: false, reason: "HTTP 404" });
	answers.set(ADDRESS, { ok: true, ics: calendar() });
	await edit(target, ADDRESS, "", OTHER);
	await advance(5 * MINUTE);
	assert.match(target.face, /<circle[^]*>Standup</);
	assert.deepEqual(logged, ["calendar 3 not up to date: HTTP 404"]);
	await advance(180 * MINUTE);
	assert.match(target.face, />ERROR</);
	hide(target);
	await show("a", ADDRESS, "", OTHER);
	assert.equal(logged.length, 1);

	const other = await show("b", ADDRESS, "https://example.com/basic.ics");
	assert.match(other.face, />URL\?</);
	assert.deepEqual(logged.slice(1), ["calendar 2 not up to date: the address is not on the calendar host"]);
	await edit(other, ADDRESS);
	assert.match(other.face, />NO EVENTS</);
	assert.doesNotMatch(logged.join(), new RegExp(`${SECRET}|Review|Standup|Private|example\\.com`));
});

test("a key marks two calendars that overlap by ten minutes, until one of them fails", async (context) => {
	const { advance, answers, feed, logged, show } = harness(context, "15:00");
	feed(...seoul("Meeting", "20260311T160000", "20260311T163000"));
	answers.set(OTHER, { ok: true, ics: calendar(...seoul("Errand", "20260311T162000", "20260311T170000")) });
	const target = await show("a", ADDRESS, OTHER);
	assert.match(target.face, />16:00<[^]*>겹침<[^]*>Meeting</);
	assert.deepEqual(logged, []);

	answers.set(OTHER, { ok: false, reason: "HTTP 404" });
	await advance(5 * MINUTE);
	assert.match(target.face, /<circle[^]*>Meeting</);
	assert.doesNotMatch(target.face, /겹침/);
	assert.deepEqual(logged, ["calendar 2 not up to date: HTTP 404"]);
});
