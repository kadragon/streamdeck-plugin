import assert from "node:assert/strict";
import { test } from "node:test";

import { streamDeck, type DidReceiveSettingsEvent, type KeyDownEvent, type WillAppearEvent, type WillDisappearEvent } from "@elgato/streamdeck";

import { HcAgentStatus } from "../src/actions/hc-agent-status";
import { HcFocusCycle } from "../src/hc/focus";
import { parseHcAgentStatus } from "../src/hc/status";
import { renderHcAgentKey } from "../src/render";

test("groups live working and waiting HC terminals by display mode", () => {
	const terminals = [
		{ state: "live", agent: "powershell.exe" },
		{ state: "live", agent: "codex", address: "t2", status: "working" },
		{ state: "live", agent: "claude-code", status: "working" },
		{ state: "live", agent: "codex", address: "t3", status: "blocked" },
		{ state: "live", agent: "claude-code", address: "t6", status: "blocked" },
		{ state: "live", agent: "codex", address: "t7", status: "idle" },
		{ state: "live", agent: "claude-code", address: "t9", status: "done" },
		{ state: "live", status: "error" },
		{ state: "finished", status: "blocked" }
	];
	assert.deepEqual(parseHcAgentStatus(JSON.stringify({ terminals })), {
		running: ["t2", undefined],
		waiting: ["t3", "t6", "t7", "t9"]
	});
});

test("rejects malformed output rather than interpreting it as zero", () => {
	assert.throws(() => parseHcAgentStatus(""));
	assert.throws(() => parseHcAgentStatus('{"error":{"kind":"unavailable"}}'), /Invalid HC terminal list/);
	assert.throws(() => parseHcAgentStatus('{"terminals":[null]}'), /Invalid HC terminal state/);
	assert.throws(() => parseHcAgentStatus('{"terminals":[{"state":"live","status":4}]}'), /Invalid HC terminal status/);
});

test("renders empty and unavailable counts distinctly", () => {
	const svg = (image: string) => decodeURIComponent(image.split(",")[1]);
	const zero = parseHcAgentStatus('{"terminals":[]}');
	const reading = parseHcAgentStatus(JSON.stringify({ terminals: [
		{ state: "live", status: "working" },
		{ state: "live", status: "working" },
		{ state: "live", status: "blocked", agent: "codex" },
		{ state: "live", status: "idle" },
		{ state: "live", status: "done" }
	] }));
	assert.match(svg(renderHcAgentKey("waiting", zero)), />0<\/text>/);
	assert.match(svg(renderHcAgentKey("waiting", undefined)), />--<\/text>/);
	const running = svg(renderHcAgentKey("running", reading));
	const waiting = svg(renderHcAgentKey("waiting", reading));
	assert.match(running, />2<\/text>[\s\S]*>RUNNING<\/text>/);
	assert.doesNotMatch(running, /WAITING/);
	assert.match(waiting, />3<\/text>[\s\S]*>WAITING<\/text>/);
	assert.doesNotMatch(waiting, /RUNNING|codex|>HC</);
	assert.match(waiting, /font-size="72">3<\/text>/);
});

test("refreshes when the SDK rejects clearing the key title", async (context) => {
	const log = context.mock.method(streamDeck.logger, "error", () => {});
	const action = new HcAgentStatus();
	let refreshed = false;
	action.refreshAll = async () => {
		refreshed = true;
	};
	const event = {
		action: {
			id: "hc-key",
			isKey: () => true,
			setTitle: async () => {
				throw new Error("SDK title update failed");
			}
		},
		payload: { settings: {} }
	} as unknown as WillAppearEvent;
	await action.onWillAppear(event);
	assert.equal(refreshed, true);
	assert.equal(log.mock.callCount(), 1);
});

test("Running and Waiting keys cycle through their own live terminals independently", async (context) => {
	context.mock.method(streamDeck.logger, "debug", () => {});
	const terminal = (status: string, address?: string) => ({ state: "live", status, address });
	let terminals: ReturnType<typeof terminal>[] | undefined = [terminal("blocked"), terminal("blocked", "t3"), terminal("working", "t4"),
		terminal("done", "t9"), terminal("working"), terminal("working", "t5")];
	const focused: string[] = [];
	const action = new HcAgentStatus(
		async () => parseHcAgentStatus(JSON.stringify({ terminals })),
		async (address) => { focused.push(address); }
	);
	let runningImage: string | undefined;
	const running = { id: "running", isKey: () => true, setImage: async (image: string) => { runningImage = image; } };
	const waiting = { ...running, id: "waiting", setImage: async () => {} };
	Object.defineProperty(action, "actions", { value: [running, waiting] });
	const press = (key: typeof running) => action.onKeyDown({ action: key } as unknown as KeyDownEvent);

	await action.onDidReceiveSettings({ action: waiting, payload: { settings: { mode: "waiting" } } } as unknown as DidReceiveSettingsEvent);
	await Promise.all([press(waiting), press(waiting), press(running)]);
	await press(waiting);
	await press(running);
	await press(running);
	await press(waiting);
	assert.deepEqual(focused, ["t3", "t9", "t4", "t3", "t5", "t4", "t9"]);
	// An unavailable reading resets only the pressed mode.
	await press(waiting);
	const live = terminals;
	terminals = undefined;
	await press(running);
	assert.equal(runningImage, renderHcAgentKey("running", undefined));
	terminals = live;
	await press(running);
	await press(waiting);
	assert.deepEqual(focused.slice(7), ["t3", "t4", "t9"]);

	terminals = [terminal("blocked"), terminal("working")];
	await press(waiting);
	await press(running);
	assert.equal(focused.length, 10);
});

test("a press still queued after every HC key disappears focuses nothing", async () => {
	const terminals = [{ state: "live", status: "blocked", address: "t3" }];
	const focused: string[] = [];
	let releaseFirstFocus = () => {};
	const action = new HcAgentStatus(
		async () => parseHcAgentStatus(JSON.stringify({ terminals })),
		async (address) => {
			focused.push(address);
			if (focused.length === 1) {
				await new Promise<void>((resolve) => { releaseFirstFocus = resolve; });
			}
		}
	);
	const key = { id: "waiting", isKey: () => true, setImage: async () => {} };
	const actions: unknown[] = [key];
	Object.defineProperty(action, "actions", { get: () => actions });
	await action.onDidReceiveSettings({ action: key, payload: { settings: { mode: "waiting" } } } as unknown as DidReceiveSettingsEvent);
	const first = action.onKeyDown({ action: key } as unknown as KeyDownEvent);
	const queued = action.onKeyDown({ action: key } as unknown as KeyDownEvent);
	while (focused.length === 0) {
		await new Promise((resolve) => setImmediate(resolve));
	}
	actions.length = 0;
	releaseFirstFocus();
	await Promise.all([first, queued]);
	assert.deepEqual(focused, ["t3"]);
});

test("a press waits out a pending refresh and focuses from a new reading", async () => {
	const pending = Promise.withResolvers<void>();
	const focused: string[] = [];
	let reads = 0;
	const action = new HcAgentStatus(async () => {
		if (++reads === 1) {
			await pending.promise;
			return { running: ["stale"], waiting: [] };
		}
		return { running: ["fresh"], waiting: [] };
	}, async (address) => { focused.push(address); });
	const key = { id: "running", isKey: () => true, setImage: async () => {} };
	Object.defineProperty(action, "actions", { value: [key] });

	const tick = action.refreshAll();
	const press = action.onKeyDown({ action: key } as unknown as KeyDownEvent);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(reads, 1);
	pending.resolve();
	await Promise.all([tick, press]);
	assert.equal(reads, 2);
	assert.deepEqual(focused, ["fresh"]);
});

test("a failed focus leaves the same target for the next queued press", async (context) => {
	const log = context.mock.method(streamDeck.logger, "error", () => {});
	const attempts: string[] = [];
	const action = new HcAgentStatus(
		async () => ({ running: ["a", "b"], waiting: [] }),
		async (address) => {
			attempts.push(address);
			if (attempts.length === 1) {
				throw new Error("focus failed");
			}
		}
	);
	const key = { id: "running", isKey: () => true, setImage: async () => {} };
	Object.defineProperty(action, "actions", { value: [key] });
	const press = () => action.onKeyDown({ action: key } as unknown as KeyDownEvent);
	await Promise.all([press(), press(), press()]);
	assert.deepEqual(attempts, ["a", "a", "b"]);
	assert.equal(log.mock.callCount(), 1);
});

test("skipping a press preserves the cursor while an empty list resets it", async () => {
	const focused: string[] = [];
	const live = { running: ["a", "b"], waiting: [] };
	const readings = [live, undefined, live, live, { running: [], waiting: [] }, live];
	const cycle = new HcFocusCycle(
		async () => readings.shift(),
		async (address) => { focused.push(address); }
	);

	await Promise.all(readings.map(() => cycle.advance("running")));
	assert.deepEqual(focused, ["a", "b", "a", "a"]);
});

test("reconnecting HC keys does not revive presses from before the disconnect", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const focused: string[] = [];
	const action = new HcAgentStatus(
		async () => ({ running: ["a", "b", "c"], waiting: [] }),
		async (address) => {
			focused.push(address);
			started.resolve();
			await release.promise;
		}
	);
	const key = { id: "hc", isKey: () => true, setTitle: async () => {}, setImage: async () => {} };
	const visible = [key];
	Object.defineProperty(action, "actions", { value: visible });
	const press = () => action.onKeyDown({ action: visible[0] } as unknown as KeyDownEvent);
	const first = press();
	await started.promise;
	const queued = press();
	visible.pop();
	action.onWillDisappear({ action: key } as unknown as WillDisappearEvent);
	visible.push({ ...key });
	await action.onWillAppear({ action: visible[0], payload: { settings: {} } } as unknown as WillAppearEvent);
	release.resolve();
	await Promise.all([first, queued]);
	assert.deepEqual(focused, ["a"]);
	await press();
	assert.deepEqual(focused, ["a", "b"]);
});

for (const transition of ["wake", "reconnect"]) {
	test(`HC ${transition} replaces an unfinished poll with a fresh terminal count`, async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const pending = Promise.withResolvers<void>();
		let reads = 0;
		const action = new HcAgentStatus(async () => {
			if (++reads === 1) {
				await pending.promise;
				return { running: ["old"], waiting: [] };
			}
			return { running: ["a", "b"], waiting: [] };
		});
		const faces: string[] = [];
		const key = {
			id: "hc", isKey: () => true, setTitle: async () => {},
			setImage: async (image: string) => { faces.push(decodeURIComponent(image)); }
		};
		const visible = [key];
		Object.defineProperty(action, "actions", { value: visible });
		const tick = action.refreshAll();
		if (transition === "reconnect") {
			visible.pop();
			action.onWillDisappear({ action: key } as unknown as WillDisappearEvent);
			visible.push({ ...key });
		}
		const fresh = transition === "wake"
			? action.refreshAll({ force: true })
			: action.onWillAppear({ action: visible[0], payload: { settings: {} } } as unknown as WillAppearEvent);
		await new Promise((resolve) => setImmediate(resolve));
		pending.resolve();
		await Promise.all([tick, fresh]);
		assert.equal(reads, 2);
		assert.equal(faces.length, 1);
		assert.match(faces[0], />2<\/text>/);
	});
}

test("a press follows the latest HC read across repeated wake events", async () => {
	const old = Promise.withResolvers<void>();
	const replaced = Promise.withResolvers<void>();
	const fresh = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	const focused: string[] = [];
	let reads = 0;
	const action = new HcAgentStatus(async () => {
		if (++reads === 1) {
			started.resolve();
			await old.promise;
			return { running: ["old"], waiting: [] };
		}
		if (reads === 2) {
			await replaced.promise;
			return { running: ["replaced"], waiting: [] };
		}
		await fresh.promise;
		return { running: ["fresh"], waiting: [] };
	}, async (address) => { focused.push(address); });
	const key = { id: "hc", isKey: () => true, setImage: async () => {} };
	Object.defineProperty(action, "actions", { value: [key] });
	const press = action.onKeyDown({ action: key } as unknown as KeyDownEvent);
	await started.promise;
	const wake = action.refreshAll({ force: true });
	old.resolve();
	await new Promise((resolve) => setImmediate(resolve));
	const secondWake = action.refreshAll({ force: true });
	replaced.resolve();
	await new Promise((resolve) => setImmediate(resolve));
	fresh.resolve();
	await Promise.all([press, wake, secondWake]);
	assert.deepEqual(focused, ["fresh"]);
});

for (const transition of ["wake", "reconnect"]) {
	test(`a press waiting on an old HC tick reuses the completed ${transition} poll`, async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const pending = Promise.withResolvers<void>();
		const focused: string[] = [];
		let reads = 0;
		const action = new HcAgentStatus(async () => {
			if (++reads === 1) {
				await pending.promise;
				return { running: ["old"], waiting: [] };
			}
			if (reads === 2) {
				return { running: ["fresh"], waiting: [] };
			}
			throw new Error("redundant poll failed");
		}, async (address) => { focused.push(address); });
		const faces: string[] = [];
		const key = {
			id: "hc", isKey: () => true, setTitle: async () => {},
			setImage: async (image: string) => { faces.push(image); }
		};
		const visible = [key];
		Object.defineProperty(action, "actions", { value: visible });
		const tick = action.refreshAll();
		const press = action.onKeyDown({ action: key } as unknown as KeyDownEvent);
		await new Promise((resolve) => setImmediate(resolve));
		if (transition === "reconnect") {
			visible.pop();
			action.onWillDisappear({ action: key } as unknown as WillDisappearEvent);
			visible.push({ ...key });
		}
		const replacement = transition === "wake"
			? action.refreshAll({ force: true })
			: action.onWillAppear({ action: visible[0], payload: { settings: {} } } as unknown as WillAppearEvent);
		await new Promise((resolve) => setImmediate(resolve));
		pending.resolve();
		await Promise.all([tick, press, replacement]);
		assert.equal(reads, 2);
		assert.deepEqual(focused, transition === "wake" ? ["fresh"] : []);
		assert.equal(faces.at(-1), renderHcAgentKey("running", { running: ["fresh"], waiting: [] }));
	});
}
