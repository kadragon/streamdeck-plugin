import tls from "node:tls";

import { EnvHttpProxyAgent, fetch as undiciFetch } from "undici";

import { parseCalendarUrl } from "./address";

/** Covers the whole request, body included; Google builds a large feed on demand. */
const FETCH_TIMEOUT_MS = 20_000;

/** Decompressed size, so a small compressed response cannot fill the memory either. */
const MAX_CALENDAR_BYTES = 10 * 1024 * 1024;

const MAX_REDIRECTS = 3;

/** Outcome of one request. `reason` is safe to log: it never holds the address or calendar content. */
export type CalendarFetch = { ok: true; ics: string } | { ok: false; reason: string };

/** What tests replace to reach a local server; the address rules themselves are not optional. */
export type FetchOptions = { timeoutMs?: number; maxBytes?: number; fetchImpl?: typeof undiciFetch };

/**
 * Proxy-aware dispatcher, created once and shared; see "Data Access" in docs/architecture.md.
 *
 * `allowH2: false` is load-bearing: a bundled h2 request fails with `http2.connect is not a function`.
 */
let agent: EnvHttpProxyAgent | undefined;

function sharedAgent(): EnvHttpProxyAgent {
	return agent ??= new EnvHttpProxyAgent({
		allowH2: false,
		connect: { ca: [...tls.getCACertificates("default"), ...tls.getCACertificates("system")] }
	});
}

/**
 * Downloads one private iCal feed, absorbing every failure into a reason.
 *
 * The address is a secret, so redirects are followed by hand and only while they stay on the
 * calendar host, and error messages, which can quote the address, are reduced to their code.
 */
export async function fetchCalendar(address: string, options: FetchOptions = {}): Promise<CalendarFetch> {
	const { timeoutMs = FETCH_TIMEOUT_MS, maxBytes = MAX_CALENDAR_BYTES, fetchImpl = undiciFetch } = options;
	try {
		const signal = AbortSignal.timeout(timeoutMs);
		let url = parseCalendarUrl(address);
		for (let redirects = 0; url !== undefined && redirects <= MAX_REDIRECTS; redirects += 1) {
			const response = await fetchImpl(url, {
				dispatcher: sharedAgent(),
				credentials: "omit",
				cache: "no-store",
				redirect: "manual",
				signal
			});
			const location = response.headers.get("location");
			if (response.status >= 300 && response.status < 400 && location !== null) {
				await response.body?.cancel().catch(() => undefined);
				url = URL.canParse(location, url) ? parseCalendarUrl(new URL(location, url).href) : undefined;
				continue;
			}
			if (response.status !== 200) {
				await response.body?.cancel().catch(() => undefined);
				return { ok: false, reason: `HTTP ${response.status}` };
			}
			return await readBody(response.body, maxBytes);
		}
		return { ok: false, reason: url === undefined ? "address or redirect outside the calendar host" : "too many redirects" };
	} catch (err) {
		return { ok: false, reason: errorCode(err) };
	}
}

async function readBody(body: AsyncIterable<Uint8Array> | null, maxBytes: number): Promise<CalendarFetch> {
	const chunks: Uint8Array[] = [];
	let size = 0;
	// Leaving the loop early cancels the rest of the download.
	for await (const chunk of body ?? []) {
		size += chunk.byteLength;
		if (size > maxBytes) {
			return { ok: false, reason: `larger than ${maxBytes} bytes` };
		}
		chunks.push(chunk);
	}
	return { ok: true, ics: Buffer.concat(chunks).toString("utf8") };
}

/** Names the innermost error by its code, such as `ENOTFOUND`, and never by its message. */
function errorCode(err: unknown): string {
	let reason = "request failed";
	let current = err;
	for (let depth = 0; current instanceof Error && depth < 4; depth += 1) {
		const { code } = current as { code?: unknown };
		if (current.name === "TimeoutError") {
			return "timed out";
		}
		if (typeof code === "string" && /^[A-Z][A-Z0-9_]*$/.test(code)) {
			reason = code;
		}
		current = current.cause;
	}
	return reason;
}
