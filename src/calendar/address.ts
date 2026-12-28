/** The only host a calendar is read from, and the page a key press opens. */
const CALENDAR_HOST = "calendar.google.com";

export const CALENDAR_PAGE = `https://${CALENDAR_HOST}/`;

/** Accepts an https address on the calendar host and nothing else: no other port, user name or password. */
export function parseCalendarUrl(entered: string): URL | undefined {
	const url = URL.canParse(entered) ? new URL(entered) : undefined;
	return url?.origin === `https://${CALENDAR_HOST}` && url.username === "" && url.password === "" ? url : undefined;
}
