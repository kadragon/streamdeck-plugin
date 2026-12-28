/** How many services one key can show. */
const MAX_SERVICES = 3;

const DEFAULT_SLOW_MS = 1000;

/** Failed checks in a row before a service is shown as down, so one lost request raises no alarm. */
export const FAILURES_BEFORE_DOWN = 2;

/** Settings as the Property Inspector saves them, one label and URL field per service. */
export type ServiceSettings = {
	[field in `label${1 | 2 | 3}` | `url${1 | 2 | 3}`]?: string;
} & {
	slowMs?: number | string;
};

/** One configured service. `url` is absent when the entered text is not a usable address. */
export type Service = { label: string; url?: string };

/** What is known about one URL. `retrying` marks an answer older than a failure not yet confirmed. */
export type ServiceReading =
	| { state: "pending" }
	| { state: "answered"; responseMs: number; retrying: boolean }
	| { state: "down" };

/** One service as the key shows it. */
export type ServiceRow = {
	label: string;
	url?: string;
	state: "pending" | "up" | "slow" | "down" | "invalid";
	responseMs?: number;
	retrying?: boolean;
};

/** Reads the configured services in order, skipping blank URL fields. */
export function parseServices(settings: ServiceSettings): Service[] {
	const services: Service[] = [];
	for (let slot = 1; slot <= MAX_SERVICES; slot += 1) {
		const entered = settings[`url${slot as 1 | 2 | 3}`]?.trim() ?? "";
		if (entered === "") {
			continue;
		}
		const url = parseServiceUrl(entered);
		const label = settings[`label${slot as 1 | 2 | 3}`]?.trim() || url?.hostname.replace(/^www\./, "") || entered;
		services.push({ label, url: url?.href });
	}
	return services;
}

/** Accepts absolute http(s) URLs. A URL carrying a user name or password is refused: checks send no credentials. */
function parseServiceUrl(entered: string): URL | undefined {
	const url = URL.canParse(entered) ? new URL(entered) : undefined;
	return url !== undefined && /^https?:$/.test(url.protocol) && url.username === "" && url.password === "" ? url : undefined;
}

export function parseSlowMs(value: number | string | undefined): number {
	const slowMs = Number(value);
	return Number.isFinite(slowMs) && slowMs > 0 ? slowMs : DEFAULT_SLOW_MS;
}

/** Combines a service with its reading; the slow threshold belongs to the key, not to the shared reading. */
export function toServiceRow(service: Service, reading: ServiceReading, slowMs: number): ServiceRow {
	if (service.url === undefined) {
		return { ...service, state: "invalid" };
	}
	if (reading.state !== "answered") {
		return { ...service, state: reading.state };
	}
	const { responseMs, retrying } = reading;
	return { ...service, state: responseMs > slowMs ? "slow" : "up", responseMs, retrying };
}

/** The URL a press opens: the first service down, then the slowest slow one, otherwise the first. */
export function worstServiceUrl(rows: ServiceRow[]): string | undefined {
	const slowest = rows
		.filter((row) => row.state === "slow")
		.sort((a, b) => (b.responseMs ?? 0) - (a.responseMs ?? 0))[0];
	const worst = rows.find((row) => row.state === "down") ?? slowest ?? rows.find((row) => row.url !== undefined);
	return worst?.url;
}
