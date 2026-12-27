import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";

import { streamDeck, type DidReceiveSettingsEvent, type KeyDownEvent, type WillAppearEvent, type WillDisappearEvent } from "@elgato/streamdeck";

import { WeeklyLimit } from "../src/actions/weekly-limit";
import { renderKey } from "../src/render";

function makeKey(id: string) {
	const images: string[] = [];
	return {
		id, images,
		isKey: () => true,
		setTitle: async () => {},
		setImage: async (image: string) => { images.push(image); }
	};
}

function weekly(context: TestContext, keys: ReturnType<typeof makeKey>[], snapshot: () => Promise<string>, history = "") {
	const action = new WeeklyLimit();
	Object.defineProperty(action, "actions", { value: keys });
	context.mock.method(fs, "readFile", async (file: string) => {
		if (file.endsWith("claude-history.jsonl")) return history;
		return file.endsWith("account-usage-claude.json") ? snapshot() : "";
	});
	return action;
}

for (const method of ["setTitle", "setImage"] as const) {
	test(`logs a failed ${method} and refreshes the next weekly key`, async (context) => {
		const log = context.mock.method(streamDeck.logger, "error", () => {});
		const first = makeKey("first");
		const second = makeKey("second");
		const failure = new Error("write failed");
		first[method] = async () => { throw failure; };
		const action = weekly(context, [first, second], async () => "");
		await action.refreshAll();
		assert.equal(log.mock.calls[0].arguments[1], failure);
		assert.equal(second.images.length, 1);
	});
}

for (const result of ["reading", "no data", "disappeared"]) {
	test(`drops a superseded weekly refresh (${result})`, async (context) => {
		const key = makeKey("weekly");
		const keys = [key];
		const started = Promise.withResolvers<void>();
		const delayed = Promise.withResolvers<string>();
		let first = true;
		const action = weekly(context, keys, async () => {
			if (!first) return "";
			first = false;
			started.resolve();
			return delayed.promise;
		});
		const pending = action.refreshAll();
		await started.promise;
		if (result === "disappeared") {
			keys.pop();
			action.onWillDisappear({ action: key } as unknown as WillDisappearEvent);
		} else {
			await action.refreshAll();
			assert.deepEqual(key.images, [renderKey({ source: "claude", caption: "no data" })]);
		}
		const now = Date.now() / 1000;
		delayed.resolve(result === "no data" ? "" : JSON.stringify({ used: 25, observed: now, reset: now + 3600 }));
		await pending;
		assert.equal(key.images.length, keys.length);
	});
}

test("dims a recent weekly reading after reset and shows its age", async (context) => {
	const key = makeKey("weekly");
	const now = Math.floor(Date.now() / 1000);
	const action = weekly(context, [key], async () =>
		JSON.stringify({ used: 42, observed: now - 600, reset: now - 60 }));
	await action.refreshAll();
	assert.deepEqual(key.images, [renderKey({ source: "claude", usedPercent: 42, caption: "10m ago", stale: true })]);
});

test("dims an old reading even when the weekly reset is still ahead", async (context) => {
	const key = makeKey("weekly");
	const now = Math.floor(Date.now() / 1000);
	const action = weekly(context, [key], async () =>
		JSON.stringify({ used: 42, observed: now - 7 * 3600, reset: now + 3600 }));
	await action.refreshAll();
	assert.deepEqual(key.images, [renderKey({ source: "claude", usedPercent: 42, caption: "7h 0m ago", stale: true })]);
});

test("the weekly key highlights usage at the configured alert threshold", async (context) => {
	const key = makeKey("weekly");
	const now = Math.floor(Date.now() / 1000);
	const action = weekly(context, [key], async () =>
		JSON.stringify({ used: 75, observed: now, reset: now + 3600 }));
	await action.onDidReceiveSettings({
		action: key, payload: { settings: { alertPercent: 75 } }
	} as unknown as DidReceiveSettingsEvent<{ alertPercent: number }>);
	assert.deepEqual(key.images, [renderKey({ source: "claude", usedPercent: 75, caption: "in 1h 0m", danger: true })]);
});

test("the weekly key warns only when usage will run out before reset", async (context) => {
	const key = makeKey("weekly");
	const now = Math.floor(Date.now() / 1000);
	let reset = now + 3 * 3600;
	// A rise from 70 to 80 in one hour leaves two hours of allowance.
	const history = JSON.stringify({ updated_at: (now - 3600) * 1000, seven_day: { used_percentage: 70 } });
	const action = weekly(context, [key], async () => JSON.stringify({ used: 80, observed: now, reset }), history);
	await action.refreshAll();
	reset = now + 3600;
	await action.refreshAll();
	assert.deepEqual(key.images, [
		renderKey({ source: "claude", usedPercent: 80, caption: "out in 2h 0m", warn: true }),
		renderKey({ source: "claude", usedPercent: 80, caption: "in 1h 0m" })
	]);
});

test("reads each weekly Claude key from its own directory and keeps Herdr to keys without one", async (context) => {
	const now = Math.floor(Date.now() / 1000);
	const home = path.join(os.homedir(), ".claude");
	const wrapper = (used: number) => JSON.stringify({
		updated_at: new Date((now - 600) * 1000).toISOString(), seven_day: { used_percentage: used }
	});
	const files = new Map([
		[path.join(home, "ai-usage", "claude.json"), wrapper(11)],
		[path.join(path.resolve("/accounts/second"), "ai-usage", "claude.json"), wrapper(22)]
	]);
	context.mock.method(fs, "readFile", async (file: string) => {
		// Newer than every wrapper snapshot, so any key that considers Herdr shows its value.
		if (file.endsWith("account-usage-claude.json")) {
			return JSON.stringify({ used: 33, observed: now, reset: now - 1 });
		}
		const content = files.get(file);
		if (content === undefined) throw new Error("ENOENT");
		return content;
	});

	const show = async (claudeConfigDir?: string) => {
		const key = makeKey("weekly");
		await new WeeklyLimit().onDidReceiveSettings({
			action: key, payload: { settings: { claudeConfigDir } }
		} as unknown as DidReceiveSettingsEvent<{ claudeConfigDir?: string }>);
		return key.images;
	};
	const face = (usedPercent: number) => [renderKey({ source: "claude", usedPercent, caption: "" })];
	const herdr = [renderKey({ source: "claude", usedPercent: 33, caption: "0m ago", stale: true })];

	assert.deepEqual(await show(path.resolve("/accounts/second")), face(22));
	assert.deepEqual(await show(home), face(11));
	assert.deepEqual(await show(path.resolve("/accounts/missing")), [renderKey({ source: "claude", caption: "no data" })]);
	assert.deepEqual(await show(), herdr);
	assert.deepEqual(await show(" "), herdr);
});

test("a rejected dashboard request stays inside the weekly key handler", async (context) => {
	const failure = new Error("SDK send failed");
	const system = streamDeck.system;
	const log = context.mock.method(streamDeck.logger, "error", () => {});
	context.mock.getter(streamDeck, "system", () => ({
		...system, openUrl: async () => { throw failure; }
	}));
	await new WeeklyLimit().onKeyDown({
		payload: { settings: {} }
	} as unknown as KeyDownEvent);
	assert.equal(log.mock.calls[0].arguments[1], failure);
});

test("the weekly ticker continues refreshing after a backward clock correction", async (context) => {
	context.mock.timers.enable({ apis: ["Date", "setInterval"], now: 7_200_000 });
	const key = makeKey("weekly");
	const action = weekly(context, [key], async () => "");
	await action.onWillAppear({ action: key, payload: { settings: {} } } as unknown as WillAppearEvent);
	context.mock.method(Date, "now", () => 3_600_000);
	context.mock.timers.tick(60_000);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(key.images.length, 2);
});

test("overlapping weekly ticks skip a key already refreshed by the later tick", async (context) => {
	context.mock.timers.enable({ apis: ["Date", "setInterval"], now: 7_200_000 });
	const first = makeKey("first");
	const second = makeKey("second");
	const action = weekly(context, [first, second], async () => "");
	const appear = (key: ReturnType<typeof makeKey>) =>
		action.onWillAppear({ action: key, payload: { settings: {} } } as unknown as WillAppearEvent);
	await appear(first);
	await appear(second);
	const release = Promise.withResolvers<void>();
	first.setTitle = () => release.promise;
	context.mock.timers.tick(59_000);
	context.mock.timers.tick(1_000);
	context.mock.timers.tick(1_000);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(second.images.length, 2);
	release.resolve();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(second.images.length, 2);
});
