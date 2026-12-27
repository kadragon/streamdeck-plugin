import {
	action,
	KeyAction,
	SingletonAction,
	streamDeck,
	type DidReceiveSettingsEvent,
	type KeyDownEvent,
	type WillAppearEvent,
	type WillDisappearEvent
} from "@elgato/streamdeck";

import { BreakTimerCycle } from "../break-timer/state";
import { renderBreakTimerKey } from "../render";

/**
 * Settings for {@link BreakTimer}. Only the interval is persisted; the timer itself is not.
 */
type BreakTimerSettings = {
	intervalMinutes?: number | string;
};

/**
 * How long the interval must stay unchanged before it resets the key.
 *
 * The inspector's text field saves on every keystroke, so retyping "25" passes through "2"; applying
 * each intermediate value would throw away a running countdown even when the final value is the same.
 */
const INTERVAL_SETTLE_MS = 1500;

/**
 * A work-interval countdown that shows when to take a break without ever interrupting work.
 *
 * Press to start, pause, or resume; when the time is up the key changes to a steady break face and
 * waits for a press to start the next cycle. Timer state lives in memory only, so a plugin restart
 * returns every key to idle, while a sleep/wake keeps the absolute end time and resolves against it.
 */
@action({ UUID: "com.kadragon.aiusage.break-timer" })
export class BreakTimer extends SingletonAction<BreakTimerSettings> {
	/** Timer per action, kept across page switches so hiding a key does not reset it. */
	readonly #cycles = new Map<string, BreakTimerCycle>();

	/** Pending interval changes, applied once the inspector stops saving new values. */
	readonly #pendingIntervals = new Map<string, { timeout: NodeJS.Timeout; intervalMinutes?: number | string }>();

	/** Keys whose last draw failed, so the ticker retries a face that no longer changes with the clock. */
	readonly #failedDraws = new Set<string>();

	/** Redraws running countdowns and failed faces once a second; it exists only while at least one key is visible. */
	#ticker?: NodeJS.Timeout;

	override async onWillAppear(ev: WillAppearEvent<BreakTimerSettings>): Promise<void> {
		// An interval changed while the key was hidden resets it, just as a change seen live does.
		this.#cycle(ev.action.id).applyInterval(ev.payload.settings.intervalMinutes);
		this.#startTicker();
		if (ev.action.isKey()) {
			// The face carries all the text, so the native title would only overlap it.
			await ev.action.setTitle("").catch((err) => streamDeck.logger.error("break timer title update failed", err));
			// Reappearing with the same context creates a new SDK action object.
			if ([...this.actions].includes(ev.action)) {
				await this.#render(ev.action);
			}
		}
	}

	override onWillDisappear(ev: WillDisappearEvent<BreakTimerSettings>): void {
		this.#cancelPendingInterval(ev.action.id);

		// The SDK removes the action from `actions` before this handler runs, so what is left here is
		// exactly the keys that stay visible. State is kept: the end time is absolute, so it needs no ticks.
		if ([...this.actions].length === 0) {
			this.#stopTicker();
		}
	}

	override onDidReceiveSettings(ev: DidReceiveSettingsEvent<BreakTimerSettings>): void {
		const { intervalMinutes } = ev.payload.settings;
		const target = ev.action;

		this.#cancelPendingInterval(target.id);
		const timeout = setTimeout(() => {
			this.#pendingIntervals.delete(target.id);
			if (this.#cycle(target.id).applyInterval(intervalMinutes) && target.isKey()) {
				void this.#render(target);
			}
		}, INTERVAL_SETTLE_MS);
		this.#pendingIntervals.set(target.id, { timeout, intervalMinutes });
	}

	override async onKeyDown(ev: KeyDownEvent<BreakTimerSettings>): Promise<void> {
		const cycle = this.#cycle(ev.action.id);
		const now = Date.now();
		// Commit edits before starting, but let a running key pause while the edit settles.
		const pending = this.#pendingIntervals.get(ev.action.id);
		if (pending !== undefined && cycle.view(now).phase !== "running") {
			this.#cancelPendingInterval(ev.action.id);
			cycle.applyInterval(pending.intervalMinutes);
		}
		cycle.press(now);
		await this.#render(ev.action);
	}

	/**
	 * Redraws every visible key, e.g. after the machine wakes and a countdown may have run out.
	 */
	async refreshAll(): Promise<void> {
		await this.#renderEach(() => true);
	}

	#startTicker(): void {
		// A rejection escaping the callback would be an unhandled rejection, which Node terminates the
		// plugin process over; the ticker has to swallow and log instead.
		this.#ticker ??= setInterval(() => {
			this.#renderEach((id) => this.#cycle(id).running || this.#failedDraws.has(id)).catch((err) => streamDeck.logger.error("break timer tick failed", err));
		}, 1000);
	}

	#stopTicker(): void {
		if (this.#ticker !== undefined) {
			clearInterval(this.#ticker);
			this.#ticker = undefined;
		}
	}

	/** Renders the matching visible keys side by side; `#render` contains each key's own failure. */
	async #renderEach(include: (actionId: string) => boolean): Promise<void> {
		const keys = [...this.actions].filter((visible): visible is KeyAction<BreakTimerSettings> => visible.isKey() && include(visible.id));
		await Promise.all(keys.map((key) => this.#render(key)));
	}

	/**
	 * Draws the key from the state as it is right now.
	 *
	 * The view is resolved with no await before `setImage`, so a tick cannot paint a face computed
	 * before a key press over the face the press just drew.
	 *
	 * A failed draw is logged and left to the ticker, never thrown: the SDK does not catch a rejected
	 * event handler, so letting it out could terminate the plugin.
	 */
	async #render(target: KeyAction<BreakTimerSettings>): Promise<void> {
		const cycle = this.#cycle(target.id);
		// Cleared before the draw rather than after it, so a slow draw is neither repeated while it is
		// pending nor able to clear the failure of a newer one.
		this.#failedDraws.delete(target.id);
		try {
			await target.setImage(renderBreakTimerKey(cycle.view(Date.now()), cycle.intervalMs));
		} catch (err) {
			this.#failedDraws.add(target.id);
			streamDeck.logger.error("break timer render failed", err);
		}
	}

	#cancelPendingInterval(actionId: string): void {
		const pending = this.#pendingIntervals.get(actionId);
		if (pending !== undefined) {
			clearTimeout(pending.timeout);
			this.#pendingIntervals.delete(actionId);
		}
	}

	#cycle(actionId: string): BreakTimerCycle {
		let cycle = this.#cycles.get(actionId);
		if (cycle === undefined) {
			cycle = new BreakTimerCycle();
			this.#cycles.set(actionId, cycle);
		}

		return cycle;
	}
}
