import tls from "node:tls";

import { EnvHttpProxyAgent, fetch as undiciFetch } from "undici";

import { describeError } from "../error-message";

/** A service that has not sent response headers by then counts as a failed check. */
export const CHECK_TIMEOUT_MS = 10_000;

/** Statuses outside 2xx and 3xx that still prove the service is serving: sign-in, method and rate limits. */
const UP_CLIENT_ERRORS = new Set([401, 403, 405, 429]);

/** Outcome of one request. `responseMs` runs from sending the request to receiving the response headers. */
export type ServiceCheck = { ok: true; responseMs: number } | { ok: false; reason: string };

/**
 * Proxy-aware dispatcher, created once and shared; see "Data Access" in docs/architecture.md.
 *
 * `allowH2: false` is load-bearing: a bundled h2 request fails with `http2.connect is not a function`,
 * which would show every h2 service as down. The operating system's certificates are trusted alongside
 * Node's own list, because an internal service signed by a private CA opens fine in the browser.
 */
let agent: EnvHttpProxyAgent | undefined;

function sharedAgent(): EnvHttpProxyAgent {
	return agent ??= new EnvHttpProxyAgent({
		allowH2: false,
		connect: { ca: [...tls.getCACertificates("default"), ...tls.getCACertificates("system")] }
	});
}

/**
 * Tells whether a status means the service works.
 *
 * A redirect is up, since an application behind a login answers with one. Other 4xx codes are not: a
 * 404 is what a front server returns when the application behind it is not deployed, and a 407 comes
 * from the proxy rather than the service.
 */
export function isUpStatus(status: number): boolean {
	return (status >= 200 && status < 400) || UP_CLIENT_ERRORS.has(status);
}

/**
 * Sends one plain GET and reports whether the service answered, absorbing every failure into a reason.
 *
 * Nothing identifies the user: no credentials, cookies or custom headers are sent. Redirects are not
 * followed, so only the host the user entered is contacted, and the body is discarded unread.
 */
export async function checkService(url: string, timeoutMs = CHECK_TIMEOUT_MS): Promise<ServiceCheck> {
	try {
		// Built before the clock starts: loading certificates on the first check is not response time.
		const dispatcher = sharedAgent();
		const startedAt = performance.now();
		const response = await undiciFetch(url, {
			dispatcher,
			credentials: "omit",
			cache: "no-store",
			redirect: "manual",
			signal: AbortSignal.timeout(timeoutMs)
		});
		const responseMs = Math.round(performance.now() - startedAt);
		await response.body?.cancel().catch(() => undefined);
		return isUpStatus(response.status) ? { ok: true, responseMs } : { ok: false, reason: `HTTP ${response.status}` };
	} catch (err) {
		return { ok: false, reason: describeError(err) };
	}
}
