/**
 * Flattens an error and its `cause` chain into one line.
 *
 * `undici` reports every transport failure as the same `TypeError: fetch failed` and puts the real
 * reason — DNS, `ECONNREFUSED`, a TLS chain error, or the bundled `http2.connect` breakage — on
 * `cause`. Reporting only the top message would make every network failure read identically.
 */
export function describeError(err: unknown): string {
	const parts: string[] = [];
	let current: unknown = err;

	for (let depth = 0; current !== undefined && current !== null && depth < 4; depth += 1) {
		parts.push(current instanceof Error ? current.message : String(current));
		current = current instanceof Error ? (current as { cause?: unknown }).cause : undefined;
	}

	return parts.join(": ");
}

/** Names the innermost error by its code, such as `ENOTFOUND`, and never by its message, which can quote an address. */
export function errorCode(err: unknown): string {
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
