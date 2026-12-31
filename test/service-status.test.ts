import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";

import { streamDeck, type DidReceiveSettingsEvent, type KeyDownEvent, type WillAppearEvent, type WillDisappearEvent } from "@elgato/streamdeck";

import { ServiceStatus } from "../src/actions/service-status";
import { renderServiceStatus } from "../src/render";
import { checkService, isUpStatus, type ServiceCheck } from "../src/services/check";
import { parseServices, parseSlowMs, worstServiceUrl, type ServiceSettings } from "../src/services/status";

// The check honours the proxy variables of the machine running the tests; the local server must stay direct.
process.env.NO_PROXY = process.env.no_proxy = "127.0.0.1";

const A = "https://a.example.com/";
const B = "https://b.example.com/";
const C = "https://c.example.com/";
const THREE: ServiceSettings = { label1: "A", url1: A, label2: "B", url2: B, label3: "C", url3: C, slowMs: 500 };
const up = (responseMs: number): ServiceCheck => ({ ok: true, responseMs });
const failed: ServiceCheck = { ok: false, reason: "HTTP 503" };

const svg = (image: string): string => decodeURIComponent(image.slice(image.indexOf(",") + 1));
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Drives the action with fake timers and a scripted answer per URL. */
function harness(context: TestContext) {
	context.mock.timers.enable({ apis: ["setInterval"] });
	const warnings = context.mock.method(streamDeck.logger, "warn", () => {});
	const opened: string[] = [];

	let clock = 0;
	const requests: string[] = [];
	const answers = new Map<string, ServiceCheck | Promise<ServiceCheck>>();
	const action = new ServiceStatus(async (url) => {
		requests.push(url);
		return answers.get(url) ?? up(100);
	}, async (url) => { opened.push(url); }, () => clock);
	const visible: ReturnType<typeof key>[] = [];
	Object.defineProperty(action, "actions", { get: () => visible });

	function key(id: string) {
		const target = { id, face: "", alerts: 0, isKey: () => true, setTitle: async () => {},
			setImage: async (image: string) => { target.face = svg(image); }, showAlert: async () => { target.alerts += 1; } };
		return target;
	}
	return {
		action, answers, opened, requests, visible, warnings,
		async show(id: string, settings: ServiceSettings) {
			const target = key(id);
			visible.push(target);
			await action.onWillAppear({ action: target, payload: { settings } } as unknown as WillAppearEvent<ServiceSettings>);
			await flush();
			return target;
		},
		hide(target: ReturnType<typeof key>) {
			visible.splice(visible.indexOf(target), 1);
			action.onWillDisappear({ action: target } as unknown as WillDisappearEvent<ServiceSettings>);
		},
		async edit(target: ReturnType<typeof key>, settings: ServiceSettings) {
			await action.onDidReceiveSettings({ action: target, payload: { settings } } as unknown as DidReceiveSettingsEvent<ServiceSettings>);
			await flush();
		},
		press: (target: ReturnType<typeof key>) => action.onKeyDown({ action: target } as unknown as KeyDownEvent<ServiceSettings>),
		async advance(ms: number) {
			for (let left = ms; left > 0; left -= 500) {
				clock += 500;
				context.mock.timers.tick(500);
				await flush();
			}
		}
	};
}

test("settings accept only absolute http(s) URLs without credentials", () => {
	assert.deepEqual(parseServices({}), []);
	assert.deepEqual(parseServices({ label1: "Only a label", url2: "  " }), []);
	assert.deepEqual(parseServices({ url1: " https://www.example.com/login ", label3: " Docs ", url3: "http://localhost:8080" }), [
		{ label: "example.com", url: "https://www.example.com/login" },
		{ label: "Docs", url: "http://localhost:8080/" }
	]);
	for (const url1 of ["example.com", "file:///etc/hosts", "https://user:secret@example.com/", "https://"]) {
		assert.deepEqual(parseServices({ label1: "X", url1 }), [{ label: "X", url: undefined }], url1);
	}
	assert.equal(parseSlowMs(undefined), 1000);
	assert.equal(parseSlowMs(""), 1000);
	assert.equal(parseSlowMs("250"), 250);
});

test("a login redirect or a sign-in status is up; server errors and missing pages are not", () => {
	for (const status of [200, 204, 301, 302, 304, 401, 403, 405, 429]) {
		assert.equal(isUpStatus(status), true, `${status}`);
	}
	for (const status of [400, 404, 407, 410, 500, 502, 503, 504]) {
		assert.equal(isUpStatus(status), false, `${status}`);
	}
});

test("a check sends one plain GET, stays on the entered host and gives up after the timeout", async () => {
	const seen: http.IncomingMessage[] = [];
	const server = http.createServer((request, response) => {
		seen.push(request);
		if (request.url === "/hang") {
			return;
		}
		if (request.url === "/login") {
			response.writeHead(302, { location: "/followed", "set-cookie": "session=1" }).end();
			return;
		}
		response.writeHead(request.url === "/broken" ? 503 : 200).end("body");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	const base = `http://127.0.0.1:${port}`;
	try {
		const first = await checkService(`${base}/login`);
		assert.equal(first.ok, true);
		assert.ok(first.ok && Number.isInteger(first.responseMs) && first.responseMs >= 0);
		assert.equal((await checkService(`${base}/ok`)).ok, true);
		assert.deepEqual(await checkService(`${base}/broken`), { ok: false, reason: "HTTP 503" });
		assert.equal((await checkService(`${base}/hang`, 50)).ok, false);

		assert.deepEqual(seen.map((request) => `${request.method} ${request.url}`), ["GET /login", "GET /ok", "GET /broken", "GET /hang"]);
		for (const { headers } of seen) {
			assert.equal(headers.cookie, undefined);
			assert.equal(headers.authorization, undefined);
		}
	} finally {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	}
	const refused = await checkService(`${base}/ok`);
	assert.ok(!refused.ok && refused.reason !== "");
});

test("each state has its own face and labels are escaped", () => {
	const face = (row: Parameters<typeof renderServiceStatus>[0][number]) => svg(renderServiceStatus([row]));
	assert.match(svg(renderServiceStatus([])), />SET UP</);
	assert.match(face({ label: "A&B", state: "up", responseMs: 84 }), />A&amp;B<[\s\S]*>84<tspan[^>]*> ms</);
	assert.match(face({ label: "A", state: "pending" }), />\.\.\.</);
	assert.match(face({ label: "A", state: "down" }), />DOWN</);
	assert.match(face({ label: "A", state: "invalid" }), />URL\?</);
	const background = (state: "up" | "slow" | "down" | "pending") => /rx="8" fill="([^"]+)"/.exec(face({ label: "A", state }))?.[1];
	assert.equal(new Set([background("up"), background("slow"), background("down"), background("pending")]).size, 4);

	const three = svg(renderServiceStatus([1, 2, 3].map((n) => ({ label: "MONITORING", state: "slow" as const, responseMs: 1000 + n }))));
	assert.match(three, />1001<[\s\S]*>1002<[\s\S]*>1003</);
	// A long label is cut, never shrunk below the legible size.
	assert.doesNotMatch(three, /MONITORING/);
	assert.ok([...three.matchAll(/font-size="([\d.]+)"/g)].every(([, size]) => Number(size) >= 17));
});

test("a press opens the first service down, then the slowest, otherwise the first", () => {
	const row = (url: string, state: "up" | "slow" | "down" | "pending" | "invalid", responseMs?: number) => ({ label: "x", url, state, responseMs });
	assert.equal(worstServiceUrl([row(A, "slow", 900), row(B, "down"), row(C, "down")]), B);
	assert.equal(worstServiceUrl([row(A, "up", 10), row(B, "slow", 900), row(C, "slow", 2000)]), C);
	assert.equal(worstServiceUrl([row(A, "pending"), row(B, "up", 10)]), A);
	assert.equal(worstServiceUrl([{ label: "bad", state: "invalid" }, row(B, "up", 10)]), B);
	assert.equal(worstServiceUrl([]), undefined);
});

test("down needs two failures in a row and is logged once", async (context) => {
	const h = harness(context);
	h.answers.set(A, up(120));
	h.answers.set(B, failed);
	const target = await h.show("key", { label1: "A", url1: A, label2: "B", url2: B });
	assert.match(target.face, />120</);
	assert.match(target.face, />\.\.\.</);
	assert.doesNotMatch(target.face, />DOWN</);

	h.answers.set(A, failed);
	await h.advance(60_000);
	// B failed twice; A keeps its last answer, dimmed, until a second failure confirms it.
	assert.equal(target.face.match(/>DOWN</g)?.length, 1);
	assert.match(target.face, /opacity="0\.6"[^>]*>120</);
	await h.press(target);
	assert.deepEqual(h.opened, [B]);

	h.answers.set(A, up(130));
	await h.advance(60_000);
	h.answers.set(A, failed);
	await h.advance(60_000);
	assert.equal(target.face.match(/>DOWN</g)?.length, 1, "a success in between restarts the count");
	assert.deepEqual(h.warnings.mock.calls.map((call) => call.arguments[0]), [
		"service check failed for b.example.com: HTTP 503",
		"service check failed for a.example.com: HTTP 503",
		"service check failed for a.example.com: HTTP 503"
	]);
});

test("keys share one check per URL and nothing is requested while no key is visible", async (context) => {
	const h = harness(context);
	h.answers.set(A, up(600));
	const first = await h.show("one", THREE);
	const second = await h.show("two", { label1: "A", url1: A, slowMs: 1000 });
	assert.deepEqual(h.requests, [A, B, C]);
	// The threshold belongs to the key, so one shared answer can be slow on one key and up on another.
	assert.match(first.face, /#5A3D14/);
	assert.doesNotMatch(second.face, /#5A3D14/);

	await h.advance(59_000);
	assert.equal(h.requests.length, 3);
	await h.advance(1000);
	assert.deepEqual(h.requests.slice(3), [A, B, C]);

	h.hide(first);
	h.hide(second);
	await h.advance(180_000);
	assert.equal(h.requests.length, 6);

	const again = await h.show("two", { label1: "A", url1: A });
	assert.equal(h.requests.length, 7);
	assert.match(again.face, />600</);
});

test("a result from before a long pause is neither shown nor counted as a failure", async (context) => {
	const h = harness(context);
	h.answers.set(A, failed);
	const settings = { label1: "A", url1: A };
	const target = await h.show("key", settings);
	h.hide(target);
	await h.advance(300_000);
	const again = await h.show("key", settings);
	assert.equal(h.requests.length, 2);
	assert.match(again.face, />\.\.\.</);
});

test("the first failure after wake starts a new outage even if the last check failed", async (context) => {
	const h = harness(context);
	h.answers.set(A, failed);
	const target = await h.show("key", { label1: "A", url1: A });
	assert.equal(h.warnings.mock.callCount(), 1);

	await h.action.refreshAfterWake();
	await flush();
	assert.deepEqual(h.requests, [A, A]);
	assert.match(target.face, />\.\.\.</);
	assert.equal(h.warnings.mock.callCount(), 2);
});

test("a pre-wake check finishing first cannot displace the running replacement", async (context) => {
	const h = harness(context);
	const old = Promise.withResolvers<ServiceCheck>();
	const fresh = Promise.withResolvers<ServiceCheck>();
	h.answers.set(A, old.promise);
	const target = await h.show("key", { label1: "A", url1: A });
	h.answers.set(A, fresh.promise);
	await h.action.refreshAfterWake();
	assert.deepEqual(h.requests, [A, A]);

	old.resolve(failed);
	await flush();
	assert.equal(h.warnings.mock.callCount(), 0);
	assert.match(target.face, />\.\.\.</);

	fresh.resolve(up(70));
	await flush();
	assert.match(target.face, />70</);
});

test("wake forgets earlier results and ignores a check still running from before", async (context) => {
	const h = harness(context);
	let finishOld = (_: ServiceCheck) => {};
	h.answers.set(A, new Promise((resolve) => { finishOld = resolve; }));
	const target = await h.show("key", { label1: "A", url1: A });
	h.answers.set(A, up(70));
	await h.action.refreshAfterWake();
	await flush();
	assert.match(target.face, />70</);
	finishOld(up(9000));
	await flush();
	assert.match(target.face, />70</);
	assert.equal(h.requests.length, 2);
});

test("a committed URL is checked at once and other edits send no request", async (context) => {
	const h = harness(context);
	const target = await h.show("key", {});
	assert.match(target.face, />SET UP</);
	await h.press(target);
	assert.equal(target.alerts, 1);
	assert.deepEqual(h.opened, []);

	await h.edit(target, { url1: B });
	assert.deepEqual(h.requests, [B]);
	assert.match(target.face, />100</);

	await h.edit(target, { label1: "Shop", url1: B, slowMs: 50 });
	assert.deepEqual(h.requests, [B]);
	assert.match(target.face, />Shop</);
	assert.match(target.face, /#5A3D14/);
});
