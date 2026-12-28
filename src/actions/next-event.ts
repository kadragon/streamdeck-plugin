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
import { calendarFace, type CalendarFace } from "../calendar/face";
import { CalendarFeeds } from "../calendar/feed";
import { fetchCalendar, type CalendarFetch } from "../calendar/fetch";
import { renderCalendar } from "../render";

/** How often the remaining time is redrawn and a due fetch looked for; the feeds own the 5-minute interval. */
const TICK_MS = 5000;

/** `url` is the private iCal address, a secret: anyone holding it can read the calendar. */
type CalendarSettings = { url?: string };

/**
 * Shows the next Google Calendar event of today; a press opens the calendar.
 *
 * Nothing here may log settings, faces or error details, which can hold the address or event content.
 */
@action({ UUID: "com.kadragon.aiusage.next-event" })
export class NextEvent extends SingletonAction<CalendarSettings> {
	/** The usable address per key, or the state shown instead of one. */
	readonly #addresses = new Map<string, URL | "setup" | "invalid">();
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
		this.#feeds = new CalendarFeeds(fetchIcs, (problem) => {
			if (problem !== undefined) {
				streamDeck.logger.warn(`calendar not up to date: ${problem}`);
			}
			this.#update();
		}, now);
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
		this.#addresses.delete(ev.action.id);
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
		this.#feeds.fetchDue(visible.flatMap(({ id }) => {
			const address = this.#addresses.get(id);
			return address instanceof URL ? address.href : [];
		}));
		for (const key of visible) {
			this.#draw(key).catch(() => {
				this.#images.delete(key.id);
				streamDeck.logger.error("next event render failed");
			});
		}
	}

	async #draw(key: Action<CalendarSettings>): Promise<void> {
		const image = renderCalendar(this.#face(key.id));
		if (key.isKey() && this.#images.get(key.id) !== image) {
			this.#images.set(key.id, image);
			await key.setImage(image);
		}
	}

	#face(actionId: string): CalendarFace {
		const address = this.#addresses.get(actionId) ?? "setup";
		return address instanceof URL ? calendarFace(this.#feeds.reading(address.href), this.now()) : { state: address };
	}

	#applySettings(actionId: string, settings: CalendarSettings): void {
		const entered = settings.url?.trim() ?? "";
		this.#addresses.set(actionId, entered === "" ? "setup" : parseCalendarUrl(entered) ?? "invalid");
	}
}
