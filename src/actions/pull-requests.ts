import {
	action,
	SingletonAction,
	streamDeck,
	type Action,
	type DidReceiveSettingsEvent,
	type KeyDownEvent,
	type WillAppearEvent,
	type WillDisappearEvent
} from "@elgato/streamdeck";

import { pullFace, waitingPulls } from "../pulls/face";
import { readForgejo } from "../pulls/forgejo";
import { readGitHub } from "../pulls/github";
import { PullMonitor, type PullReading } from "../pulls/monitor";
import { listPage, parseSources, type PullSettings } from "../pulls/settings";
import type { PullRead, PullSource } from "../pulls/types";
import { renderPullRequests } from "../render";

/** How often a due read is looked for; the monitor owns the 2-minute interval. */
const TICK_MS = 5000;

const readSource = (source: PullSource): Promise<PullRead> => source === "github" ? readGitHub() : readForgejo(source);

/**
 * Counts the open pull requests that wait for the user and shows their CI state; a press opens one.
 *
 * Nothing here may log settings, URLs or error details, which can name a private host or repository.
 */
@action({ UUID: "com.kadragon.aiusage.pull-requests" })
export class PullRequests extends SingletonAction<PullSettings> {
	readonly #sources = new Map<string, (PullSource | "invalid")[]>();
	/** The problem last logged per source, so an outage is logged once however many keys show it. */
	readonly #problems = new Map<PullSource | "invalid", string | undefined>();
	/** The last image per key, so a tick that changes nothing sends nothing. */
	readonly #images = new Map<string, string>();
	readonly #monitor: PullMonitor;
	#ticker?: NodeJS.Timeout;

	constructor(
		read: (source: PullSource) => Promise<PullRead> = readSource,
		private readonly openUrl: (url: string) => Promise<void> = (url) => streamDeck.system.openUrl(url),
		now = () => Date.now()
	) {
		super();
		this.#monitor = new PullMonitor(read, () => this.#update(), now);
	}

	override async onWillAppear(ev: WillAppearEvent<PullSettings>): Promise<void> {
		this.#images.delete(ev.action.id);
		this.#sources.set(ev.action.id, parseSources(ev.payload.settings));
		this.#ticker ??= setInterval(() => this.#update(), TICK_MS);
		this.#update();
		if (ev.action.isKey()) {
			// The face carries all the text, so the native title would only overlap it.
			await ev.action.setTitle("").catch(() => streamDeck.logger.error("pull requests title update failed"));
		}
	}

	override onWillDisappear(ev: WillDisappearEvent<PullSettings>): void {
		this.#sources.delete(ev.action.id);
		if ([...this.actions].length === 0) {
			clearInterval(this.#ticker);
			this.#ticker = undefined;
		}
	}

	/** The inspector saves the address only when the user commits it, so a half-typed host is never contacted. */
	override onDidReceiveSettings(ev: DidReceiveSettingsEvent<PullSettings>): void {
		this.#sources.set(ev.action.id, parseSources(ev.payload.settings));
		this.#update();
	}

	/** Opens the first pull request with failed CI, else the first one, else the list of the first source. */
	override async onKeyDown(ev: KeyDownEvent<PullSettings>): Promise<void> {
		const pulls = waitingPulls(this.#readings(ev.action.id));
		const source = this.#sources.get(ev.action.id)?.find((entry) => entry !== "invalid");
		const url = (pulls.find(({ ci }) => ci === "failed") ?? pulls[0])?.url ?? (source && listPage(source));
		await (url === undefined ? ev.action.showAlert() : this.openUrl(url))
			.catch(() => streamDeck.logger.error("opening a pull request failed"));
	}

	/** Reads every visible source again; until then the counts are marked as old. */
	refreshAfterWake(): void {
		this.#monitor.expire();
		this.#update();
	}

	/** Starts the reads that are due and redraws every visible key whose face changed. */
	#update(): void {
		const visible = [...this.actions];
		const sources = new Set(visible.flatMap(({ id }) => this.#sources.get(id) ?? []));
		this.#monitor.readDue([...sources].filter((source) => source !== "invalid"));
		this.#logProblems(sources);
		for (const key of visible) {
			this.#draw(key).catch(() => {
				this.#images.delete(key.id);
				streamDeck.logger.error("pull requests render failed");
			});
		}
	}

	async #draw(key: Action<PullSettings>): Promise<void> {
		const image = renderPullRequests(pullFace(this.#readings(key.id)));
		if (key.isKey() && this.#images.get(key.id) !== image) {
			this.#images.set(key.id, image);
			await key.setImage(image);
		}
	}

	#readings(actionId: string): (PullReading | "invalid")[] {
		return (this.#sources.get(actionId) ?? []).map((source) => source === "invalid" ? source : this.#monitor.reading(source));
	}

	#logProblems(sources: Iterable<PullSource | "invalid">): void {
		for (const source of sources) {
			const problem = source === "invalid" ? "the address is not an https URL" : this.#monitor.reading(source).problem;
			if (problem !== undefined && problem !== this.#problems.get(source)) {
				streamDeck.logger.warn(`${source === "github" ? "GitHub" : "Forgejo"} pull requests not up to date: ${problem}`);
			}
			this.#problems.set(source, problem);
		}
	}
}
