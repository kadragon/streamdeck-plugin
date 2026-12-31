import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";

import { streamDeck, type DidReceiveSettingsEvent, type KeyDownEvent, type WillAppearEvent, type WillDisappearEvent } from "@elgato/streamdeck";
import { fetch as undiciFetch } from "undici";

import { PullRequests } from "../src/actions/pull-requests";
import { runCommand, type CommandResult, type RunCommand } from "../src/pulls/command";
import { pullFace } from "../src/pulls/face";
import { readForgejo } from "../src/pulls/forgejo";
import { readGitHub } from "../src/pulls/github";
import { parseSources, type PullSettings } from "../src/pulls/settings";
import type { CiState, PullRead, PullRequest, PullSource } from "../src/pulls/types";
import { renderPullRequests } from "../src/render";

const FORGEJO = "https://git.example.com";
const SECRET = "s3cret-value";
const SECOND = 1000;

const svg = (image: string): string => decodeURIComponent(image.slice(image.indexOf(",") + 1));
const flush = () => new Promise((resolve) => setImmediate(resolve));
const pull = (name: string, ci: CiState = "passed"): PullRequest => ({ url: `https://github.com/example/${name}/pull/1`, ci });
const read = (...pulls: PullRequest[]): PullRead => ({ ok: true, pulls });
const failed: PullRead = { ok: false, reason: "HTTP 502" };

test("GitHub is on by default and Forgejo takes only an https address without credentials", () => {
	assert.deepEqual(parseSources({}), ["github"]);
	assert.deepEqual(parseSources({ github: false }), []);
	assert.deepEqual(parseSources({ github: false, forgejoUrl: " https://Git.Example.com:3000/forge/?tab=1#top " }), ["https://git.example.com:3000/forge"]);
	assert.deepEqual(parseSources({ forgejoUrl: `${FORGEJO}/` }), ["github", FORGEJO]);
	for (const forgejoUrl of ["git.example.com", "http://git.example.com", "https://user:secret@git.example.com", "https://", "file:///etc/hosts"]) {
		assert.deepEqual(parseSources({ github: false, forgejoUrl }), ["invalid"], forgejoUrl);
	}
});

test("commands get their input, report how they failed and are ended by the timeout", async () => {
	const node = (code: string, options = {}) => runCommand(process.execPath, ["-e", code], options);
	const echoed = await node("process.stdin.pipe(process.stdout); console.error(process.env.PROBE)", { input: "a\nb\n", env: { PROBE: "set" } });
	assert.deepEqual(echoed, { stdout: "a\nb\n", stderr: "set\n", failure: undefined });
	assert.deepEqual((await node("process.exit(4)", { input: "unread" })).failure, { exit: 4 });
	assert.equal((await node("setInterval(() => {}, 1000)", { timeoutMs: 300 })).failure, "timed out");
	assert.equal((await runCommand("no-such-command-here", [])).failure, "missing");
});

type Node = { url: string; statusCheckRollup: { state: string } | null } | null;
const node = (name: string, state?: string): Node => ({ url: pull(name).url, statusCheckRollup: state === undefined ? null : { state } });
const search = (nodes: Node[], issueCount = nodes.length) => ({ issueCount, nodes });
const github = (result: Partial<CommandResult>) => readGitHub(async () => ({ stdout: "", stderr: "", ...result }));
const answer = (authored: unknown, review: unknown = search([]), owned: unknown = search([])) => JSON.stringify({ data: { authored, review, owned } });

test("GitHub pull requests are counted once with the CI state of their last commit", async () => {
	const calls: string[][] = [];
	const result = await readGitHub(async (command, args) => {
		calls.push([command, ...args]);
		return {
			stdout: answer(search([node("a", "SUCCESS"), node("b", "FAILURE")]), search([node("c", "PENDING"), node("d", "ERROR")]), search([node("b", "FAILURE"), node("e", "EXPECTED"), node("f")])),
			stderr: ""
		};
	});
	assert.deepEqual(result, { ok: true, problem: undefined, pulls: [
		pull("a"), pull("b", "failed"), pull("c", "running"), pull("d", "failed"), pull("e", "running"), pull("f", "none")
	] });
	assert.equal(calls.length, 1);
	const query = calls[0]!.join(" ");
	for (const qualifier of ["author:@me", "review-requested:@me", "user:@me"]) {
		assert.match(query, new RegExp(`is:pr is:open draft:false archived:false [^"]*${qualifier}"`));
	}
});

test("a truncated or partial GitHub answer is marked and never passes as a complete one", async () => {
	for (const stdout of [answer(search([node("a", "SUCCESS")], 101)), answer(search([node("a", "SUCCESS"), null])), answer(search([node("a", "SUCCESS")]), null), answer(search([node("a", "NEW_STATE")]))]) {
		const result = await github({ stdout });
		assert.ok(result.ok && result.pulls.length === 1 && result.problem !== undefined, stdout);
	}
	const partial = await github({ stdout: answer(search([])), stderr: "gh: denied for example/private", failure: { exit: 1 } });
	assert.ok(partial.ok && partial.problem !== undefined && !partial.problem.includes("example"));
	assert.equal((await github({ stdout: "{}" })).ok, false);
});

test("GitHub failures tell a missing sign-in apart and never quote gh", async () => {
	const reason = async (result: Partial<CommandResult>) => {
		const outcome = await github(result);
		return outcome.ok ? "ok" : outcome.reason;
	};
	assert.equal(await reason({ failure: { exit: 4 }, stderr: "run gh auth login" }), "not signed in");
	assert.equal(await reason({ failure: { exit: 1 }, stdout: `{"message":"Bad credentials"}`, stderr: "gh: Bad credentials (HTTP 401)" }), "not signed in");
	assert.equal(await reason({ failure: { exit: 1 }, stderr: "gh: example/private broke (HTTP 502)" }), "HTTP 502");
	assert.equal(await reason({ failure: { exit: 1 }, stderr: "example/private" }), "gh exited with code 1");
	assert.equal(await reason({ failure: "missing" }), "the gh command was not found");
	assert.equal(await reason({ failure: "timed out" }), "gh timed out");
});

type Reply = { status?: number; body?: unknown; headers?: http.OutgoingHttpHeaders };

/** Serves `routes` in place of git.example.com and answers the credential helper from `stored`. */
async function forgejo(context: TestContext, routes: (path: string) => Reply | undefined, stored = `username=me\npassword=${SECRET}\n`) {
	const seen: { method?: string; url: string; authorization?: string }[] = [];
	const server = http.createServer((request, response) => {
		seen.push({ method: request.method, url: request.url!, authorization: request.headers.authorization });
		const reply = routes(request.url!);
		if (reply !== undefined) {
			response.writeHead(reply.status ?? 200, reply.headers).end(JSON.stringify(reply.body ?? null));
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	context.after(() => { server.closeAllConnections(); server.close(); });
	const local = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	const requested: string[] = [];
	const commands: { command: string; args: string[]; input?: string }[] = [];
	const run: RunCommand = async (command, args, options) => {
		commands.push({ command, args, input: options?.input });
		return { stdout: command === "git" ? "C:/Git/libexec/git-core\n" : stored, stderr: "" };
	};
	return {
		seen, requested, commands,
		read: (options = {}) => readForgejo(FORGEJO, {
			run,
			platform: "win32",
			// Everything but the destination and the TLS dispatcher is what production sends.
			fetchImpl: (async (url: string, init: object) => {
				requested.push(url);
				return undiciFetch(url.replace(FORGEJO, local), { ...init, dispatcher: undefined });
			}) as typeof undiciFetch,
			...options
		})
	};
}

type FakePull = { number: number; state?: string; draft?: boolean; archived?: boolean; pullStatus?: number; statusCode?: number; checks?: number; listed?: number };

/** Routes of a server on which `created` and `requested` are the results of the two searches. */
function api(created: FakePull[], requested: FakePull[] = [], pageSize = 50) {
	const all = [...created, ...requested];
	return (path: string): Reply | undefined => {
		const { pathname, searchParams } = new URL(path, FORGEJO);
		if (pathname === "/api/v1/repos/issues/search") {
			const hits = searchParams.get("created") === "true" ? created : requested;
			const page = Number(searchParams.get("page"));
			return {
				headers: { "x-total-count": hits.length },
				body: hits.slice((page - 1) * pageSize, page * pageSize).map(({ number }) => ({ number, title: "Secret title", repository: { owner: "example", name: "app" } }))
			};
		}
		const number = Number(/\/pulls\/(\d+)$/.exec(pathname)?.[1] ?? /\/commits\/0*(\d+)\/status$/.exec(pathname)?.[1]);
		const hit = all.find((entry) => entry.number === number)!;
		return pathname.includes("/commits/")
			? { status: hit.statusCode, headers: hit.state ? { "x-total-count": hit.checks ?? 1 } : {}, body: { state: hit.state ?? "", statuses: hit.state ? Array.from({ length: hit.listed ?? 1 }, () => ({})) : null } }
			: { status: hit.pullStatus, body: { state: "open", draft: hit.draft ?? false, head: { sha: String(number).padStart(40, "0") }, base: { repo: { archived: hit.archived ?? false } } } };
	};
}

const states = (result: PullRead) => result.ok ? result.pulls.map(({ url, ci }) => `${url.slice(`${FORGEJO}/example/app/pulls/`.length)} ${ci}`) : result.reason;

test("Forgejo pull requests are counted once with the CI state of their head commit", async (context) => {
	const server = await forgejo(context, api(
		[{ number: 1, state: "success" }, { number: 2, state: "failure" }, { number: 3, draft: true }, { number: 4, archived: true }, { number: 5, state: "" }],
		[{ number: 2, state: "failure" }, { number: 6, state: "pending" }, { number: 7, state: "error" }, { number: 8, state: "warning" }]
	));
	const result = await server.read();
	assert.deepEqual(states(result), ["1 passed", "2 failed", "5 none", "6 running", "7 failed", "8 passed"]);
	assert.ok(result.ok && result.problem === undefined);

	// Only GETs with the header, only to the configured host, and the credential in no address or argument.
	const authorization = `Basic ${Buffer.from(`me:${SECRET}`).toString("base64")}`;
	assert.ok(server.seen.every((request) => request.method === "GET" && request.authorization === authorization));
	assert.ok(server.requested.every((url) => url.startsWith(`${FORGEJO}/api/v1/`) && !url.includes(SECRET)));
	assert.deepEqual(server.commands, [
		{ command: "git", args: ["--exec-path"], input: undefined },
		{ command: "C:/Git/libexec/git-core/git-credential-wincred.exe", args: ["get"], input: "protocol=https\nhost=git.example.com\n\n" }
	]);
});

test("a stored password can span lines and loses only its trailing newlines", async (context) => {
	for (const [stored, expected] of [
		[`username=me\r\npassword=${SECRET}\r\n\r\n\r\n`, `me:${SECRET}`],
		["username=me\npassword=one\ntwo\n\n", "me:one\ntwo"],
		["username=me\npassword=one\ntwo\noauth_refresh_token=other\n", "me:one\ntwo"],
		["password=one=1\nusername=me\n", "me:one=1"]
	]) {
		const server = await forgejo(context, api([]), stored);
		assert.equal((await server.read()).ok, true);
		assert.equal(Buffer.from(server.seen[0]!.authorization!.slice("Basic ".length), "base64").toString(), expected);
	}
});

test("Forgejo results that are cut or unreadable are marked as incomplete", async (context) => {
	const many = Array.from({ length: 120 }, (_, index) => ({ number: index + 1, state: "success" }));
	const paged = await (await forgejo(context, api(many))).read();
	assert.ok(paged.ok && paged.pulls.length === 120 && paged.problem === undefined, "all pages are read");
	// A server that sends smaller pages than asked for runs into the page limit.
	const cut = await (await forgejo(context, api(many, [], 20))).read();
	assert.ok(cut.ok && cut.pulls.length === 60 && cut.problem !== undefined);

	for (const broken of [{ pullStatus: 404 }, { statusCode: 500 }, { state: "new-state" }, { state: "success", checks: 80, listed: 50 }, { state: "success", checks: 40, listed: 30 }]) {
		const result = await (await forgejo(context, api([{ number: 1, ...broken }]))).read();
		assert.deepEqual(states(result), ["1 none"]);
		assert.ok(result.ok && result.problem !== undefined, JSON.stringify(broken));
	}

	const routes = api([{ number: 1, state: "success" }]);
	const stateless = await (await forgejo(context, (path) => path.includes("/commits/") ? { body: {} } : routes(path))).read();
	assert.ok(stateless.ok && stateless.problem !== undefined, "a status without a state is not a commit without CI");

	// A pull request opened or closed between two pages moves the others across the page boundary.
	const pages = async (...answers: { total: number; from: number; to: number }[]) => {
		const server = await forgejo(context, (path) => {
			const page = /created=true.*&page=(\d)/.exec(path)?.[1];
			if (page === undefined) {
				return api(many)(path);
			}
			const { total, from, to } = answers[Number(page) - 1]!;
			return { headers: { "x-total-count": total }, body: (api(many.slice(from, to))(path.replace(`&page=${page}`, "&page=1"))!).body };
		});
		const result = await server.read();
		return result.ok && result.problem === undefined;
	};
	assert.equal(await pages({ total: 51, from: 0, to: 50 }, { total: 51, from: 50, to: 51 }), true);
	assert.equal(await pages({ total: 51, from: 0, to: 50 }, { total: 51, from: 49, to: 50 }), false, "a repeated entry hides another one");
	assert.equal(await pages({ total: 51, from: 0, to: 50 }, { total: 50, from: 50, to: 50 }), false, "the total fell");
	assert.equal(await pages({ total: 101, from: 0, to: 50 }, { total: 102, from: 50, to: 100 }, { total: 101, from: 100, to: 101 }), false, "the total moved and returned");

	// Without a total only an empty page proves the end.
	const uncounted = await forgejo(context, (path) => ({ ...routes(path), headers: {} }));
	const result = await uncounted.read();
	assert.ok(result.ok && result.pulls.length === 1 && result.problem === undefined);

	const traversal = await forgejo(context, (path) => path.includes("search") ? { headers: { "x-total-count": 1 }, body: [{ number: 1, repository: { owner: "..", name: "admin" } }] } : {});
	const refused = await traversal.read();
	assert.ok(refused.ok && refused.pulls.length === 0 && refused.problem !== undefined);
	assert.ok(traversal.requested.every((url) => url.includes("/repos/issues/search")));
});

test("Forgejo failures tell a missing sign-in apart, follow no redirect and end by the timeout", async (context) => {
	const reason = async (reply: Reply | undefined, options = {}, stored?: string) => {
		const server = await forgejo(context, () => reply, stored);
		const result = await server.read(options);
		return { reason: result.ok ? "ok" : result.reason, requests: server.seen.length };
	};
	assert.match((await reason({ status: 401 })).reason, /^not signed in: the server refused/);
	assert.deepEqual(await reason({}, {}, ""), { reason: "not signed in: git has no stored sign-in for the server", requests: 0 });
	assert.deepEqual(await reason({ status: 302, headers: { location: "/elsewhere" } }), { reason: "HTTP 302", requests: 1 });
	assert.equal((await reason({ status: 503 })).reason, "HTTP 503");
	assert.equal((await reason({ body: { message: "no list" } })).reason, "the answer is not a list of pull requests");
	assert.equal((await reason({ body: ["x".repeat(2000)] }, { maxBytes: 1000 })).reason, "an answer is larger than 1000 bytes");
	assert.equal((await reason(undefined, { timeoutMs: 100 })).reason, "timed out");
	assert.equal((await reason({}, { platform: "darwin" })).requests, 0);

	// A failing helper may have printed the password already.
	const leaking = await reason({}, { run: async (command: string) => ({ stdout: `password=${SECRET}\n`, stderr: SECRET, failure: command === "git" ? undefined : { exit: 1 } }) });
	assert.deepEqual(leaking, { reason: "git's credential helper failed", requests: 0 });
});

test("each state has its own face and the text stays legible", () => {
	const face = (open: number, failures = 0, running = 0, old = false) => svg(renderPullRequests({ state: "counted", open, failed: failures, running, old }));
	const background = (image: string) => /<rect width="144" height="144" fill="([^"]+)"/.exec(image)?.[1];
	assert.match(face(0), />0</);
	assert.equal(background(face(0)), background(face(4)));
	assert.equal(new Set([background(face(4)), background(face(4, 1, 2)), background(face(4, 0, 2))]).size, 3);
	assert.equal(background(face(4, 1)), background(face(4, 1, 2)));
	assert.match(face(12, 3, 4), />12<[\s\S]*>3 failed<[\s\S]*>4 running</);
	assert.doesNotMatch(face(12, 3), /running/);
	assert.doesNotMatch(face(12), /failed|running|circle/);
	assert.match(face(12, 0, 0, true), /opacity="0\.6"[\s\S]*<circle/);
	assert.ok([...face(120, 100, 100).matchAll(/font-size="([\d.]+)"/g)].every(([, size]) => Number(size) >= 21));
	for (const [state, text] of [["setup", "SET UP"], ["invalid", "URL?"], ["loading", "..."], ["failed", "ERROR"]] as const) {
		assert.ok(svg(renderPullRequests({ state })).includes(`>${text}<`));
	}
});

test("zero is shown only when every source has just answered completely", () => {
	const none = { pulls: [], current: true, failed: false };
	const down = { pulls: [], current: false, failed: true };
	const waiting = { current: false, failed: false };
	const one = { pulls: [pull("a")], current: true, failed: false };
	assert.deepEqual(pullFace([none, none]), { state: "counted", open: 0, failed: 0, running: 0, old: false });
	assert.equal(pullFace([none, down]).state, "failed");
	assert.equal(pullFace([none, waiting]).state, "loading");
	assert.equal(pullFace([none, "invalid"]).state, "invalid");
	assert.equal(pullFace([down, waiting, "invalid"]).state, "failed");
	assert.equal(pullFace([]).state, "setup");
	for (const other of [down, waiting, "invalid" as const]) {
		assert.deepEqual(pullFace([one, other]), { state: "counted", open: 1, failed: 0, running: 0, old: true });
	}
});

/** Drives the action with fake timers and a scripted answer per source. */
function harness(context: TestContext) {
	context.mock.timers.enable({ apis: ["setInterval"] });
	const logged: string[] = [];
	for (const level of ["warn", "error", "info", "debug"] as const) {
		context.mock.method(streamDeck.logger, level, (...data: unknown[]) => { logged.push(data.join(" ")); });
	}
	let clock = 1_000_000_000_000;
	const opened: string[] = [];
	const reads: PullSource[] = [];
	const answers = new Map<PullSource, PullRead | Promise<PullRead>>();
	const action = new PullRequests(async (source) => {
		reads.push(source);
		return answers.get(source) ?? read();
	}, async (url) => { opened.push(url); }, () => clock);
	const visible: ReturnType<typeof key>[] = [];
	Object.defineProperty(action, "actions", { get: () => visible });

	function key(id: string) {
		const target = { id, face: "", images: 0, alerts: 0, isKey: () => true, setTitle: async () => {},
			setImage: async (image: string) => { target.face = svg(image); target.images += 1; }, showAlert: async () => { target.alerts += 1; } };
		return target;
	}
	return {
		action, answers, logged, opened, reads,
		async show(id: string, settings: PullSettings) {
			const target = key(id);
			visible.push(target);
			await action.onWillAppear({ action: target, payload: { settings } } as unknown as WillAppearEvent<PullSettings>);
			await flush();
			return target;
		},
		hide(target: ReturnType<typeof key>) {
			visible.splice(visible.indexOf(target), 1);
			action.onWillDisappear({ action: target } as unknown as WillDisappearEvent<PullSettings>);
		},
		async edit(target: ReturnType<typeof key>, settings: PullSettings) {
			action.onDidReceiveSettings({ action: target, payload: { settings } } as unknown as DidReceiveSettingsEvent<PullSettings>);
			await flush();
		},
		async press(target: ReturnType<typeof key>) {
			await action.onKeyDown({ action: target } as unknown as KeyDownEvent<PullSettings>);
			return opened.at(-1);
		},
		async advance(ms: number) {
			for (let left = ms; left > 0; left -= 5 * SECOND) {
				clock += 5 * SECOND;
				context.mock.timers.tick(5 * SECOND);
				await flush();
			}
		}
	};
}

test("keys share one read every two minutes and nothing is read while no key is visible", async (context) => {
	const h = harness(context);
	h.answers.set("github", read(pull("a")));
	const first = await h.show("one", {});
	const second = await h.show("two", { forgejoUrl: FORGEJO });
	assert.deepEqual(h.reads, ["github", FORGEJO]);
	await h.advance(115 * SECOND);
	assert.equal(h.reads.length, 2);
	assert.match(first.face, />1</);
	const { images } = first;
	await h.advance(5 * SECOND);
	assert.deepEqual(h.reads.slice(2), ["github", FORGEJO]);
	assert.equal(first.images, images, "an unchanged face is not sent again");

	h.hide(first);
	h.hide(second);
	await h.advance(600 * SECOND);
	assert.equal(h.reads.length, 4);
	h.answers.set("github", new Promise(() => {}));
	const again = await h.show("one", {});
	assert.equal(h.reads.length, 5);
	assert.match(again.face, />1<[\s\S]*<circle/, "a result from before a pause is marked until the new one arrives");
});

test("a press opens the first failure, then the first pull request, then the list", async (context) => {
	const h = harness(context);
	const target = await h.show("key", { forgejoUrl: FORGEJO });
	assert.match(target.face, />0</);
	assert.equal(await h.press(target), "https://github.com/pulls");

	h.answers.set("github", read(pull("a"), pull("b", "running")));
	h.answers.set(FORGEJO, read(pull("c", "failed"), pull("d", "failed")));
	await h.advance(120 * SECOND);
	assert.match(target.face, />4<[\s\S]*>2 failed<[\s\S]*>1 running</);
	assert.equal(await h.press(target), pull("c").url);
	h.answers.set(FORGEJO, read());
	await h.advance(120 * SECOND);
	assert.equal(await h.press(target), pull("a").url);

	await h.edit(target, { github: false, forgejoUrl: FORGEJO });
	assert.equal(await h.press(target), `${FORGEJO}/pulls`);
	await h.edit(target, { github: false });
	assert.match(target.face, />SET UP</);
	await h.press(target);
	assert.equal(target.alerts, 1);
});

test("a failing source leaves the other one shown, marked, and is logged once without details", async (context) => {
	const h = harness(context);
	h.answers.set("github", read(pull("a", "failed")));
	h.answers.set(FORGEJO, { ok: false, reason: "not signed in" });
	const target = await h.show("key", { forgejoUrl: FORGEJO });
	await h.show("other", { forgejoUrl: FORGEJO });
	assert.match(target.face, />1<[\s\S]*>1 failed<[\s\S]*<circle/);

	h.answers.set("github", read());
	await h.advance(120 * SECOND);
	assert.match(target.face, />ERROR</);
	h.answers.set(FORGEJO, read());
	await h.advance(120 * SECOND);
	assert.match(target.face, />0</);

	h.answers.set("github", { ...read(), problem: "some pull requests could not be read" } as PullRead);
	await h.advance(120 * SECOND);
	assert.match(target.face, />ERROR</, "an incomplete read never shows 0");
	assert.deepEqual(h.logged, [
		"Forgejo pull requests not up to date: not signed in",
		"GitHub pull requests not up to date: some pull requests could not be read"
	]);
});

test("the last result of a failing source is kept, marked, for an hour", async (context) => {
	const h = harness(context);
	h.answers.set("github", read(pull("a")));
	const target = await h.show("key", {});
	h.answers.set("github", failed);
	await h.advance(120 * SECOND);
	assert.match(target.face, />1<[\s\S]*<circle/);
	// The first two failures are retried after 30 seconds, later ones at the usual interval.
	await h.advance(60 * SECOND);
	assert.equal(h.reads.length, 4);
	await h.advance(115 * SECOND);
	assert.equal(h.reads.length, 4);
	await h.advance(3600 * SECOND);
	assert.match(target.face, />ERROR</);
	assert.equal(h.logged.length, 1);
});

test("wake reads again at once, marks earlier results and ignores a read from before", async (context) => {
	const h = harness(context);
	h.answers.set("github", read(pull("a")));
	const target = await h.show("key", {});
	let finishOld = (_: PullRead) => {};
	h.answers.set("github", new Promise((resolve) => { finishOld = resolve; }));
	await h.advance(120 * SECOND);
	let finishNew = (_: PullRead) => {};
	h.answers.set("github", new Promise((resolve) => { finishNew = resolve; }));
	h.action.refreshAfterWake();
	await flush();
	assert.equal(h.reads.length, 3);
	assert.match(target.face, />1<[\s\S]*<circle/);
	finishOld(read());
	await flush();
	assert.match(target.face, />1</);
	finishNew(read(pull("a"), pull("b")));
	await flush();
	assert.match(target.face, />2</);
	assert.doesNotMatch(target.face, /<circle/);
});

test("an address that is not https is never contacted", async (context) => {
	const h = harness(context);
	const target = await h.show("key", { github: false, forgejoUrl: "http://git.example.com" });
	assert.match(target.face, />URL\?</);
	assert.deepEqual(h.reads, []);
	assert.deepEqual(h.logged, ["Forgejo pull requests not up to date: the address is not an https URL"]);
	const run = context.mock.fn(async () => ({ stdout: "", stderr: "", failure: "missing" as const }));
	const direct = await readForgejo("http://git.example.com", { platform: "win32", run });
	assert.equal(run.mock.callCount(), 0);
	assert.deepEqual(direct, { ok: false, reason: "the address is not an https URL" });
});
