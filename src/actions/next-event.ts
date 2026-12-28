import {
	action,
	SingletonAction,
	streamDeck,
	type Action,
	type DidReceiveSettingsEvent,
	type WillAppearEvent,
	type WillDisappearEvent
} from "@elgato/streamdeck";

import { CALENDAR_PAGE, parseCalendarUrl } from "../calendar/address";
import { calendarFace, type CalendarSource } from "../calendar/face";
import { CalendarFeeds } from "../calendar/feed";
import { fetchCalendar, type CalendarFetch } from "../calendar/fetch";
import { renderCalendar } from "../render";

/** How often the remaining time is redrawn and a due fetch looked for; the feeds own the 5-minute interval. */
const TICK_MS = 5000;

/**
 * The calendars in inspector order: `url` is the first one, where versions with a single calendar kept
 * theirs, and `more` the rest. A blank address keeps its place, so positions match the inspector.
 *
 * An address is a secret: anyone holding it can read the calendar. The inspector also saves a `name`
 * for each calendar, which only the inspector shows.
 */
type CalendarSettings = { url?: string; more?: { url?: string }[] };

/**
 * Shows the next event of today across Google calendars; a press opens the calendar.
 *
 * Nothing here may log settings, faces or error details, which can hold the address or event content.
 */
@action({ UUID: "com.kadragon.aiusage.next-event" })
export class NextEvent extends SingletonAction<CalendarSettings> {
	/** The calendars per key with their position in the inspector, blank ones left out. */
	readonly #calendars = new Map<string, { position: number; address: URL | "invalid" }[]>();
	/** The problems last logged per key, so an outage is logged once. Kept while a key is hidden. */
	readonly #problems = new Map<string, string[]>();
	/** The last image per key, so a tick that changes nothing sends nothing. */
	readonly #images = new Map<string, string>();
	readonly #feeds: CalendarFeeds;
	#ticker?: NodeJS.Timeout;

	constructor(
		fetchIcs: (address: string) => Promise<CalendarFetch> = fetchCalendar,
		private readonly openUrl: (url: string) => Promise<void> = (url) => streamDeck.system.openUrl(url),
		private readonly now = () => Date.now()
	) {
		super();
		this.#feeds = new CalendarFeeds(fetchIcs, () => this.#update(), now);
	}

	override async onWillAppear(ev: WillAppearEvent<CalendarSettings>): Promise<void> {
		this.#images.delete(ev.action.id);
		this.#applySettings(ev.action.id, ev.payload.settings);
		this.#ticker ??= setInterval(() => this.#update(), TICK_MS);
		this.#update();
		if (ev.action.isKey()) {
			// The face carries all the text, so the native title would only overlap it.
			await ev.action.setTitle("").catch(() => streamDeck.logger.error("next event title update failed"));
		}
	}

	override onWillDisappear(ev: WillDisappearEvent<CalendarSettings>): void {
		this.#calendars.delete(ev.action.id);
		if ([...this.actions].length === 0) {
			clearInterval(this.#ticker);
			this.#ticker = undefined;
		}
	}

	/** The inspector saves an address only when the user commits it, so a half-typed one never gets here. */
	override onDidReceiveSettings(ev: DidReceiveSettingsEvent<CalendarSettings>): void {
		this.#applySettings(ev.action.id, ev.payload.settings);
		this.#update();
	}

	override async onKeyDown(): Promise<void> {
		await this.openUrl(CALENDAR_PAGE).catch(() => streamDeck.logger.error("opening the calendar failed"));
	}

	/** Fetches every visible calendar again; until then its events are marked as old. */
	refreshAfterWake(): void {
		this.#feeds.expire();
		this.#update();
	}

	/** Starts the fetches that are due and redraws every visible key whose face changed. */
	#update(): void {
		const visible = [...this.actions];
		this.#feeds.fetchDue(visible.flatMap(({ id }) => (this.#calendars.get(id) ?? [])
			.flatMap(({ address }) => address === "invalid" ? [] : address.href)));
		for (const key of visible) {
			this.#logProblems(key.id);
			this.#draw(key).catch(() => {
				this.#images.delete(key.id);
				streamDeck.logger.error("next event render failed");
			});
		}
	}

	async #draw(key: Action<CalendarSettings>): Promise<void> {
		const image = renderCalendar(calendarFace((this.#calendars.get(key.id) ?? []).map(({ address }) => this.#source(address)), this.now()));
		if (key.isKey() && this.#images.get(key.id) !== image) {
			this.#images.set(key.id, image);
			await key.setImage(image);
		}
	}

	#source(address: URL | "invalid"): CalendarSource {
		return address === "invalid" ? address : this.#feeds.reading(address.href);
	}

	/** Names a calendar by its position only; its address and its name stay out of the log. */
	#logProblems(actionId: string): void {
		const problems = (this.#calendars.get(actionId) ?? []).flatMap(({ position, address }) => {
			const source = this.#source(address);
			const problem = source === "invalid" ? "the address is not on the calendar host" : source.problem;
			return problem === undefined ? [] : `calendar ${position} not up to date: ${problem}`;
		});
		const logged = this.#problems.get(actionId) ?? [];
		this.#problems.set(actionId, problems);
		for (const problem of problems.filter((line) => !logged.includes(line))) {
			streamDeck.logger.warn(problem);
		}
	}

	#applySettings(actionId: string, settings: CalendarSettings): void {
		this.#calendars.set(actionId, [settings, ...settings.more ?? []].flatMap(({ url }, index) => {
			const entered = url?.trim() ?? "";
			return entered === "" ? [] : { position: index + 1, address: parseCalendarUrl(entered) ?? "invalid" };
		}));
	}
}
