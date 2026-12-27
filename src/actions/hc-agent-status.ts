import {
	action,
	SingletonAction,
	streamDeck,
	type DidReceiveSettingsEvent,
	type KeyDownEvent,
	type WillAppearEvent,
	type WillDisappearEvent
} from "@elgato/streamdeck";

import { HcFocusCycle } from "../hc/focus";
import { focusHcAgent, readHcAgentStatus, type HcAgentStatusReading, type HcDisplayMode } from "../hc/status";
import { renderHcAgentKey } from "../render";

const REFRESH_INTERVAL_MS = 5000;

type HcSettings = { mode?: HcDisplayMode };

@action({ UUID: "com.kadragon.aiusage.hc-agent-status" })
export class HcAgentStatus extends SingletonAction<HcSettings> {
	readonly #modes = new Map<string, HcDisplayMode>();
	#ticker?: NodeJS.Timeout;
	#refreshing?: Promise<void>;
	#revision = 0;
	readonly #focus: HcFocusCycle;
	#reading?: HcAgentStatusReading;

	constructor(
		private readonly readStatus = readHcAgentStatus,
		focusAgent = focusHcAgent
	) {
		super();
		this.#focus = new HcFocusCycle(() => this.#refreshForPress(), focusAgent);
	}

	override async onWillAppear(event: WillAppearEvent<HcSettings>): Promise<void> {
		this.#setMode(event.action.id, event.payload.settings);
		if (event.action.isKey()) {
			await event.action.setTitle("").catch((error) => streamDeck.logger.error("HC key title update failed", error));
		}
		if ([...this.actions].length > 0) {
			this.#ticker ??= setInterval(() => {
				this.refreshAll().catch((error) => streamDeck.logger.error("HC status tick failed", error));
			}, REFRESH_INTERVAL_MS);
		}
		await this.refreshAll();
	}

	override onWillDisappear(event: WillDisappearEvent<HcSettings>): void {
		this.#modes.delete(event.action.id);
		if ([...this.actions].length === 0) {
			this.#focus.cancelPending();
			this.#invalidatePoll();
			clearInterval(this.#ticker);
			this.#ticker = undefined;
		}
	}

	override async onDidReceiveSettings(event: DidReceiveSettingsEvent<HcSettings>): Promise<void> {
		this.#setMode(event.action.id, event.payload.settings);
		if (event.action.isKey()) {
			await event.action.setImage(this.#image(event.action.id))
				.catch((error) => streamDeck.logger.error("HC key mode render failed", error));
		}
	}

	override async onKeyDown(event: KeyDownEvent<HcSettings>): Promise<void> {
		const mode = this.#modes.get(event.action.id) ?? "running";
		await this.#focus.advance(mode).catch((error: NodeJS.ErrnoException) => {
			streamDeck.logger.error("HC agent focus failed", error.code ?? error.name);
		});
	}

	#invalidatePoll(): void {
		this.#revision++;
		this.#refreshing = undefined;
		this.#reading = undefined;
	}

	async refreshAll(options: { force?: boolean } = {}): Promise<void> {
		if (options.force) {
			this.#invalidatePoll();
		}
		if ([...this.actions].length === 0) {
			return;
		}
		const revision = this.#revision;
		this.#refreshing ??= this.#refresh(revision).finally(() => {
			if (revision === this.#revision) {
				this.#refreshing = undefined;
			}
		});
		await this.#refreshing;
	}

	async #refresh(revision: number): Promise<void> {
		const reading = await this.readStatus().catch((error: NodeJS.ErrnoException) => {
			// Do not log subprocess output, which can include terminal metadata.
			streamDeck.logger.debug("HC terminal list unavailable", error.code ?? error.name);
			return undefined;
		});
		// A command launched before sleep or disconnect may finish after its replacement.
		if (revision !== this.#revision) {
			return;
		}
		this.#reading = reading;
		const results = await Promise.allSettled([...this.actions].map((visible) => (
			visible.isKey() ? visible.setImage(this.#image(visible.id)) : undefined
		)));
		for (const result of results) {
			if (result.status === "rejected") {
				streamDeck.logger.error("HC status render failed", result.reason);
			}
		}
	}

	async #refreshForPress(): Promise<HcAgentStatusReading | undefined> {
		// A tick already in flight read `hc ls` before this press; wait for it, then read again.
		const revision = this.#revision;
		await this.#refreshing?.catch(() => undefined);
		// Wake or reconnect already requested a newer list, even if that poll has finished.
		if (revision === this.#revision) {
			await this.refreshAll();
		}
		// Each wake can supersede the poll the press was waiting for.
		while (this.#refreshing) {
			await this.#refreshing;
		}
		// With no key left, refreshAll() skipped the read and the cached list may be stale.
		if ([...this.actions].length === 0) {
			return undefined;
		}
		// An unavailable list resets the pressed mode just like an empty list.
		return this.#reading ?? { running: [], waiting: [] };
	}

	#setMode(id: string, settings: HcSettings): void {
		this.#modes.set(id, settings.mode === "waiting" ? "waiting" : "running");
	}

	#image(id: string): string {
		return renderHcAgentKey(this.#modes.get(id) ?? "running", this.#reading);
	}
}
