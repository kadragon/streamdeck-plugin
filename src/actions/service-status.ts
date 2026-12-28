import {
	action,
	SingletonAction,
	streamDeck,
	type DidReceiveSettingsEvent,
	type KeyDownEvent,
	type WillAppearEvent,
	type WillDisappearEvent
} from "@elgato/streamdeck";

import { renderServiceStatus } from "../render";
import { checkService, type ServiceCheck } from "../services/check";
import { ServiceMonitor } from "../services/monitor";
import { parseServices, parseSlowMs, toServiceRow, worstServiceUrl, type Service, type ServiceRow, type ServiceSettings } from "../services/status";

/** How often the visible URLs are looked over for a due check; the monitor owns the 60-second interval. */
const TICK_MS = 5000;

type KeyConfig = { services: Service[]; slowMs: number };

/** Shows whether up to three web services respond and how fast; a press opens the worst one. */
@action({ UUID: "com.kadragon.aiusage.service-status" })
export class ServiceStatus extends SingletonAction<ServiceSettings> {
	readonly #configs = new Map<string, KeyConfig>();
	readonly #monitor: ServiceMonitor;
	#ticker?: NodeJS.Timeout;

	constructor(
		check: (url: string) => Promise<ServiceCheck> = checkService,
		private readonly openUrl: (url: string) => Promise<void> = (url) => streamDeck.system.openUrl(url),
		now = () => performance.now()
	) {
		super();
		this.#monitor = new ServiceMonitor(check, (url, failure) => {
			if (failure !== undefined) {
				// Only the host: a path or query can carry something private.
				streamDeck.logger.warn(`service check failed for ${new URL(url).host}: ${failure}`);
			}
			this.#renderAll(url).catch((err) => streamDeck.logger.error("service status render failed", err));
		}, now);
	}

	override async onWillAppear(ev: WillAppearEvent<ServiceSettings>): Promise<void> {
		this.#applySettings(ev.action.id, ev.payload.settings);
		this.#ticker ??= setInterval(() => this.#checkVisible(), TICK_MS);
		this.#checkVisible();
		if (ev.action.isKey()) {
			// The face carries all the text, so the native title would only overlap it.
			await ev.action.setTitle("").catch((err) => streamDeck.logger.error("service status title update failed", err));
		}
		await this.#renderAll();
	}

	override onWillDisappear(ev: WillDisappearEvent<ServiceSettings>): void {
		this.#configs.delete(ev.action.id);
		if ([...this.actions].length === 0) {
			clearInterval(this.#ticker);
			this.#ticker = undefined;
		}
	}

	/**
	 * Checks a changed URL at once. The inspector saves a URL only when the user commits it, so a
	 * half-typed one, which could name someone else's host, never gets here.
	 */
	override async onDidReceiveSettings(ev: DidReceiveSettingsEvent<ServiceSettings>): Promise<void> {
		this.#applySettings(ev.action.id, ev.payload.settings);
		this.#checkVisible();
		await this.#renderAll();
	}

	override async onKeyDown(ev: KeyDownEvent<ServiceSettings>): Promise<void> {
		const url = worstServiceUrl(this.#rows(ev.action.id));
		try {
			await (url === undefined ? ev.action.showAlert() : this.openUrl(url));
		} catch (err) {
			streamDeck.logger.error("opening a service failed", err);
		}
	}

	/** Forgets results from before the machine slept and checks every visible service again. */
	async refreshAfterWake(): Promise<void> {
		this.#monitor.reset();
		this.#checkVisible();
		await this.#renderAll();
	}

	#checkVisible(): void {
		const services = [...this.actions].flatMap((visible) => this.#configs.get(visible.id)?.services ?? []);
		this.#monitor.checkDue(services.flatMap((service) => service.url ?? []));
	}

	/** Draws every visible key, or only those showing `url`. */
	async #renderAll(url?: string): Promise<void> {
		await Promise.all([...this.actions].map(async (visible) => {
			const rows = this.#rows(visible.id);
			if (visible.isKey() && (url === undefined || rows.some((row) => row.url === url))) {
				await visible.setImage(renderServiceStatus(rows))
					.catch((err) => streamDeck.logger.error("service status render failed", err));
			}
		}));
	}

	#rows(actionId: string): ServiceRow[] {
		const config = this.#configs.get(actionId);
		return config?.services.map((service) => toServiceRow(
			service,
			service.url === undefined ? { state: "pending" } : this.#monitor.reading(service.url),
			config.slowMs
		)) ?? [];
	}

	#applySettings(actionId: string, settings: ServiceSettings): void {
		this.#configs.set(actionId, { services: parseServices(settings), slowMs: parseSlowMs(settings.slowMs) });
	}
}
