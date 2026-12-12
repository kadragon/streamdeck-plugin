import type { HcAgentStatusReading, HcDisplayMode } from "./status";

export class HcFocusCycle {
	#tail: Promise<void> = Promise.resolve();
	readonly #lastFocused: Partial<Record<HcDisplayMode, string>> = {};

	constructor(
		private readonly refresh: () => Promise<HcAgentStatusReading | undefined>,
		private readonly focus: (address: string) => Promise<void>
	) {}

	advance(mode: HcDisplayMode): Promise<void> {
		const task = this.#tail.then(() => this.#advance(mode));
		// Report failure to this caller without blocking subsequent presses.
		this.#tail = task.catch(() => undefined);
		return task;
	}

	async #advance(mode: HcDisplayMode): Promise<void> {
		const reading = await this.refresh();
		if (!reading) {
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
