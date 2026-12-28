import tls from "node:tls";

import { EnvHttpProxyAgent, fetch as undiciFetch } from "undici";

import { errorCode } from "../error-message";
import { readText } from "../response-body";
import { runCommand, type RunCommand } from "./command";
import { parseForgejoUrl } from "./settings";
import { NOT_SIGNED_IN, type CiState, type PullRead, type PullRequest } from "./types";

/** Covers all requests of one read together. */
const READ_TIMEOUT_MS = 30_000;

/** Decompressed size of one answer, far above a page of `PAGE_SIZE` entries. */
const MAX_ANSWER_BYTES = 5 * 1024 * 1024;

const PAGE_SIZE = 50;
const MAX_PAGES = 3;

/** Pull requests looked up at the same time, each with two requests. */
const PARALLEL_LOOKUPS = 5;

/** `warning` is a pass with remarks on Forgejo; an empty state means the commit has no CI. */
const CI_STATES: Record<string, CiState> = {
	"": "none",
	error: "failed",
	failure: "failed",
	pending: "running",
	success: "passed",
	warning: "passed",
	skipped: "passed"
};

/** What tests replace: the commands, the transport and the limits. */
export type ForgejoOptions = { run?: RunCommand; fetchImpl?: typeof undiciFetch; timeoutMs?: number; maxBytes?: number; platform?: NodeJS.Platform };

/** One answer of the API. `total` is the number of entries on all pages, if the server says so. */
type Answer = { status: number; body: any; total?: number };
type Get = (path: string) => Promise<Answer>;

/** A failure whose message is safe to log. */
class ReadError extends Error {}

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
 * Reads the waiting pull requests of one Forgejo server, absorbing every failure into a reason.
 *
 * This is the only module that holds the Forgejo credential. It lives in local variables for the
 * length of one read and leaves the process only as a header to the host git stored it for.
 */
export async function readForgejo(base: string, options: ForgejoOptions = {}): Promise<PullRead> {
	const { run = runCommand, fetchImpl = undiciFetch, timeoutMs = READ_TIMEOUT_MS, maxBytes = MAX_ANSWER_BYTES, platform = process.platform } = options;
	const address = parseForgejoUrl(base);
	if (address === undefined) {
		return { ok: false, reason: "the address is not an https URL" };
	}
	try {
		const authorization = await storedAuthorization(new URL(address).host, run, platform);
		const signal = AbortSignal.timeout(timeoutMs);
		return await readWaiting(address, async (path) => {
			const response = await fetchImpl(`${address}/api/v1${path}`, {
				dispatcher: sharedAgent(),
				headers: { accept: "application/json", authorization },
				cache: "no-store",
				// A redirect could lead to another host; it counts as a failed request instead.
				redirect: "manual",
				signal
			});
			if (response.status === 401) {
				await response.body?.cancel().catch(() => undefined);
				throw new ReadError(`${NOT_SIGNED_IN}: the server refused the sign-in stored by git`);
			}
			if (response.status !== 200) {
				await response.body?.cancel().catch(() => undefined);
				return { status: response.status, body: undefined };
			}
			const total = response.headers.get("x-total-count");
			const text = await readText(response.body, maxBytes);
			if (text === undefined) {
				throw new ReadError(`an answer is larger than ${maxBytes} bytes`);
			}
			return { status: 200, body: parseJson(text), total: total === null ? undefined : Number(total) };
		});
	} catch (err) {
		return { ok: false, reason: err instanceof ReadError ? err.message : errorCode(err) };
	}
}

/**
 * Looks up the sign-in git stored for the host and builds the header from it.
 *
 * It asks the Windows credential store helper directly: unlike `git credential fill` and the
 * configured helpers, it only reads the store and never opens a prompt or window.
 */
async function storedAuthorization(host: string, run: RunCommand, platform: NodeJS.Platform): Promise<string> {
	if (platform !== "win32") {
		throw new ReadError("the sign-in stored by git can only be read on Windows");
	}
	const directory = await run("git", ["--exec-path"], { programFile: "Git/cmd/git.exe" });
	if (directory.failure !== undefined) {
		throw new ReadError(directory.failure === "missing" ? "the git command was not found" : "git --exec-path failed");
	}
	const stored = await run(`${directory.stdout.trim()}/git-credential-wincred.exe`, ["get"], { input: `protocol=https\nhost=${host}\n\n` });
	if (stored.failure !== undefined) {
		throw new ReadError(stored.failure === "missing" ? "git's Windows credential helper was not found" : "git's credential helper failed");
	}
	const username = /^username=(.*)$/m.exec(stored.stdout)?.[1]?.trimEnd() ?? "";
	// The value can span several lines, so it ends only at the next attribute or at the end.
	const password = /^password=([\s\S]*?)(?=^(?:username|password_expiry_utc|oauth_refresh_token)=|(?![\s\S]))/m.exec(stored.stdout)?.[1]?.replace(/[\r\n]+$/, "") ?? "";
	if (password === "") {
		throw new ReadError(`${NOT_SIGNED_IN}: git has no stored sign-in for the server`);
	}
	return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
}

async function readWaiting(address: string, get: Get): Promise<PullRead> {
	const created = await searchPulls(get, "created");
	const requested = await searchPulls(get, "review_requested");
	const entries = [...new Map([...created.found, ...requested.found]).values()];
	let complete = created.complete && requested.complete;

	const pulls: PullRequest[] = [];
	for (let start = 0; start < entries.length; start += PARALLEL_LOOKUPS) {
		const lookups = entries.slice(start, start + PARALLEL_LOOKUPS)
			.map(async ({ repository, number }) => ({
				// Built here rather than taken from the answer, so a press can only open the configured server.
				url: `${address}/${repository}/pulls/${number}`,
				ci: await readCi(get, `/repos/${repository}`, number)
			}));
		for (const { url, ci } of await Promise.all(lookups)) {
			complete &&= ci !== undefined;
			if (ci !== "not waiting") {
				pulls.push({ url, ci: ci ?? "none" });
			}
		}
	}
	return { ok: true, pulls, problem: complete ? undefined : "some pull requests could not be read" };
}

type Found = Map<string, { repository: string; number: number }>;

/**
 * Collects the pages of one search. It is `complete` only when the server confirms that nothing is
 * missing: entries move between pages when a pull request is opened or closed during the search.
 */
async function searchPulls(get: Get, filter: string): Promise<{ found: Found; complete: boolean }> {
	const found: Found = new Map();
	let received = 0;
	const totals = new Set<number | undefined>();
	for (let page = 1; page <= MAX_PAGES; page += 1) {
		const { status, body, total } = await get(`/repos/issues/search?type=pulls&state=open&${filter}=true&limit=${PAGE_SIZE}&page=${page}`);
		if (status !== 200) {
			throw new ReadError(`HTTP ${status}`);
		}
		if (!Array.isArray(body)) {
			throw new ReadError("the answer is not a list of pull requests");
		}
		for (const item of body) {
			const { owner, name } = item?.repository ?? {};
			if (isPathSegment(owner) && isPathSegment(name) && Number.isInteger(item.number)) {
				found.set(`${owner}/${name}/${item.number}`, { repository: `${owner}/${name}`, number: item.number });
			}
		}
		received += body.length;
		totals.add(total);
		if (body.length === 0 || (total !== undefined && received >= total)) {
			return { found, complete: totals.size === 1 && found.size === (total ?? received) };
		}
	}
	return { found, complete: false };
}

/** Reads the CI state of one pull request; `undefined` when it cannot be read. */
async function readCi(get: Get, repository: string, number: number): Promise<CiState | "not waiting" | undefined> {
	const { body: pull } = await get(`${repository}/pulls/${number}`);
	if (pull?.draft === true || pull?.base?.repo?.archived === true || pull?.state === "closed") {
		return "not waiting";
	}
	const sha = pull?.head?.sha;
	if (typeof sha !== "string" || !/^[0-9a-f]+$/.test(sha)) {
		return undefined;
	}
	const { status, body, total } = await get(`${repository}/commits/${sha}/status?limit=${PAGE_SIZE}`);
	const ci = status === 200 ? CI_STATES[body?.state] : undefined;
	// The server combines only the statuses of the page, so a failure can be missing from a cut list.
	return ci !== "failed" && (total ?? 0) > (body?.statuses?.length ?? 0) ? undefined : ci;
}

/** Owner and repository names go into a request path, where `..` or a slash would change the target. */
function isPathSegment(value: unknown): value is string {
	return typeof value === "string" && /^[\w.-]+$/.test(value) && !/^\.+$/.test(value);
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		throw new ReadError("the answer is not JSON");
	}
}
