import type { HcAgentStatusReading, HcDisplayMode } from "./status";

export class HcFocusCycle {
	#generation = 0;
	#tail: Promise<void> = Promise.resolve();
	readonly #lastFocused: Partial<Record<HcDisplayMode, string>> = {};

	constructor(
		private readonly refresh: () => Promise<HcAgentStatusReading | undefined>,
		private readonly focus: (address: string) => Promise<void>
	) {}

	/** A new appearance must not revive a queued press or a press still reading the terminal list. */
	cancelPending(): void {
		this.#generation++;
	}

	advance(mode: HcDisplayMode): Promise<void> {
		const generation = this.#generation;
		const task = this.#tail.then(() => this.#advance(mode, generation));
		// Report failure to this caller without blocking subsequent presses.
		this.#tail = task.catch(() => undefined);
		return task;
	}

	async #advance(mode: HcDisplayMode, generation: number): Promise<void> {
		if (generation !== this.#generation) {
			return;
		}
		const reading = await this.refresh();
		if (!reading || generation !== this.#generation) {
			return;
		}
		const addresses = reading[mode].filter((address) => address !== undefined);
		const previous = addresses.findIndex((address) => address === this.#lastFocused[mode]);
		const next = addresses[previous + 1] ?? addresses[0];
		if (next === undefined) {
			delete this.#lastFocused[mode];
			return;
		}
		await this.focus(next);
		this.#lastFocused[mode] = next;
	}
}
