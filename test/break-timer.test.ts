import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { streamDeck, type DidReceiveSettingsEvent, type KeyDownEvent, type WillAppearEvent, type WillDisappearEvent } from "@elgato/streamdeck";

import { BreakTimer } from "../src/actions/break-timer";
import { DEFAULT_INTERVAL_MINUTES, IDLE, normalizeIntervalMinutes, pressBreakTimer, resolveBreakTimer } from "../src/break-timer/state";

const MINUTE = 60_000;
const INTERVAL = 25 * MINUTE;

test("a press cycles idle -> running -> paused -> running and keeps the remaining time", () => {
	let now = 1_000_000;
	let state = pressBreakTimer(IDLE, INTERVAL, now);
	assert.deepEqual(resolveBreakTimer(state, now), { phase: "running", remainingMs: INTERVAL });

	now += 10 * MINUTE;
	state = pressBreakTimer(state, INTERVAL, now);
	assert.deepEqual(state, { phase: "paused", remainingMs: 15 * MINUTE });

	// Time spent paused does not count down.
	now += 60 * MINUTE;
	assert.deepEqual(resolveBreakTimer(state, now), { phase: "paused", remainingMs: 15 * MINUTE });

	state = pressBreakTimer(state, INTERVAL, now);
	assert.deepEqual(state, { phase: "running", endsAt: now + 15 * MINUTE });
});

test("reaching the end time shows a break and never restarts on its own", () => {
	const start = 0;
	const running = pressBreakTimer(IDLE, INTERVAL, start);

	assert.equal(resolveBreakTimer(running, INTERVAL - 1).phase, "running");
	assert.deepEqual(resolveBreakTimer(running, INTERVAL), { phase: "break" });
	assert.deepEqual(resolveBreakTimer(running, INTERVAL + 5 * 60 * MINUTE), { phase: "break" });

	// Only a press starts the next cycle, and it starts a full interval from the press.
	const next = pressBreakTimer(resolveBreakTimer(running, INTERVAL + 3 * MINUTE), INTERVAL, INTERVAL + 3 * MINUTE);
	assert.deepEqual(next, { phase: "running", endsAt: INTERVAL + 3 * MINUTE + INTERVAL });
});

test("a clock jump from sleep resolves against the absolute end time", () => {
	const running = pressBreakTimer(IDLE, INTERVAL, 0);

	assert.deepEqual(resolveBreakTimer(running, 20 * MINUTE), { phase: "running", remainingMs: 5 * MINUTE });
	assert.deepEqual(resolveBreakTimer(running, 8 * 60 * MINUTE), { phase: "break" });

	// A press that lands after the end time while the key still showed a countdown starts a new cycle
	// instead of pausing an expired one.
	assert.deepEqual(pressBreakTimer(running, INTERVAL, 8 * 60 * MINUTE), { phase: "running", endsAt: 8 * 60 * MINUTE + INTERVAL });
});

test("interval minutes accept integers 1-180 and fall back to the default otherwise", () => {
	assert.equal(DEFAULT_INTERVAL_MINUTES, 25);
	assert.equal(normalizeIntervalMinutes(undefined), 25);
	assert.equal(normalizeIntervalMinutes(1), 1);
	assert.equal(normalizeIntervalMinutes(180), 180);
	assert.equal(normalizeIntervalMinutes("50"), 50);
	assert.equal(normalizeIntervalMinutes(0), 25);
	assert.equal(normalizeIntervalMinutes(181), 25);
	assert.equal(normalizeIntervalMinutes(2.5), 25);
	assert.equal(normalizeIntervalMinutes(Number.NaN), 25);
	assert.equal(normalizeIntervalMinutes(""), 25);
	assert.equal(normalizeIntervalMinutes("abc"), 25);
	assert.equal(normalizeIntervalMinutes("1e2"), 25);
	assert.equal(normalizeIntervalMinutes("0x1F"), 25);
	assert.equal(normalizeIntervalMinutes("60.0"), 25);
});

/** One break timer key on a fake deck and a fake clock; `faces` records what the key drew. */
function breakTimerKey(t: TestContext) {
	t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 0 });
	const timer = new BreakTimer();
	const faces: string[] = [];
	let failures = 0;
	let titleFails = false;
	const key = {
		id: "break",
		isKey: () => true,
		setTitle: async () => {
			if (titleFails) {
				throw new Error("title failed");
			}
		},
		setImage: async (image: string) => {
			if (failures > 0) {
				failures -= 1;
				throw new Error("draw failed");
			}
			faces.push(decodeURIComponent(image));
		}
	};
	const visible: unknown[] = [];
	Object.defineProperty(timer, "actions", { get: () => visible });
	const event = (intervalMinutes?: number | string) => ({ action: key, payload: { settings: { intervalMinutes } } });
	return {
		faces,
		failDraws: (count: number) => { failures = count; },
		failTitles: () => { titleFails = true; },
		show: async (minutes?: number | string) => {
			visible.push(key);
			await timer.onWillAppear(event(minutes) as unknown as WillAppearEvent<object>);
		},
		hide: () => {
			visible.length = 0;
			timer.onWillDisappear(event() as unknown as WillDisappearEvent<object>);
		},
		configure: (minutes?: number | string) => timer.onDidReceiveSettings(event(minutes) as unknown as DidReceiveSettingsEvent<object>),
		press: () => timer.onKeyDown(event() as unknown as KeyDownEvent<object>)
	};
}

test("a key draws its interval and counts down only while it runs", async (t) => {
	const key = breakTimerKey(t);
	await key.show("10");
	assert.match(key.faces.at(-1)!, />READY<[\s\S]*>10:00</);
	t.mock.timers.tick(3_000);
	assert.equal(key.faces.length, 1);

	await key.press();
	t.mock.timers.tick(1_000);
	assert.match(key.faces.at(-1)!, />FOCUS<[\s\S]*>9:59</);

	await key.press();
	const drawn = key.faces.length;
	t.mock.timers.tick(5_000);
	assert.equal(key.faces.length, drawn);
	assert.match(key.faces.at(-1)!, />PAUSED<[\s\S]*>9:59</);
});

test("an expired key draws its break face once and waits for a press", async (t) => {
	const key = breakTimerKey(t);
	await key.show(1);
	await key.press();
	t.mock.timers.tick(MINUTE);
	assert.match(key.faces.at(-1)!, />BREAK</);

	const drawn = key.faces.length;
	t.mock.timers.tick(MINUTE);
	assert.equal(key.faces.length, drawn);

	await key.press();
	assert.match(key.faces.at(-1)!, />FOCUS<[\s\S]*>1:00</);
});

test("a break face that fails to draw is retried until it shows, then left alone", async (t) => {
	const log = t.mock.method(streamDeck.logger, "error", () => {});
	const settle = () => new Promise((resolve) => setImmediate(resolve));
	const key = breakTimerKey(t);
	await key.show(1);
	await key.press();
	t.mock.timers.tick(MINUTE - 1_000);
	assert.match(key.faces.at(-1)!, />FOCUS<[\s\S]*>0:01</);

	key.failDraws(2);
	for (let tick = 0; tick < 2; tick += 1) {
		t.mock.timers.tick(1_000);
		await settle();
		assert.match(key.faces.at(-1)!, />FOCUS</);
	}
	assert.equal(log.mock.callCount(), 2);

	t.mock.timers.tick(1_000);
	await settle();
	assert.match(key.faces.at(-1)!, />BREAK</);

	const drawn = key.faces.length;
	for (let tick = 0; tick < 5; tick += 1) {
		t.mock.timers.tick(1_000);
		await settle();
	}
	assert.equal(key.faces.length, drawn);
});

test("a failed title reset is logged and the face is still drawn", async (t) => {
	const log = t.mock.method(streamDeck.logger, "error", () => {});
	const key = breakTimerKey(t);
	key.failTitles();
	await key.show(10);
	assert.match(key.faces.at(-1)!, />READY<[\s\S]*>10:00</);
	assert.equal(log.mock.callCount(), 1);
});

test("a failed draw on appear is logged and retried by the ticker", async (t) => {
	const log = t.mock.method(streamDeck.logger, "error", () => {});
	const key = breakTimerKey(t);
	key.failDraws(1);
	await key.show(10);
	assert.equal(key.faces.length, 0);
	assert.equal(log.mock.callCount(), 1);

	t.mock.timers.tick(1_000);
	assert.match(key.faces.at(-1)!, />READY<[\s\S]*>10:00</);
});

test("a failed draw on press is logged and retried by the ticker", async (t) => {
	const log = t.mock.method(streamDeck.logger, "error", () => {});
	const key = breakTimerKey(t);
	await key.show(10);
	await key.press();

	// The second press pauses the key, so only the failed draw makes the ticker visit it again.
	key.failDraws(1);
	await key.press();
	assert.match(key.faces.at(-1)!, />FOCUS</);
	assert.equal(log.mock.callCount(), 1);

	t.mock.timers.tick(1_000);
	assert.match(key.faces.at(-1)!, />PAUSED<[\s\S]*>10:00</);
});

test("a countdown survives a page switch unless the interval changed meanwhile", async (t) => {
	const key = breakTimerKey(t);
	await key.show(10);
	await key.press();
	key.hide();
	t.mock.timers.tick(2 * MINUTE);
	await key.show("10");
	assert.match(key.faces.at(-1)!, />FOCUS<[\s\S]*>8:00</);

	key.hide();
	await key.show(20);
	assert.match(key.faces.at(-1)!, />READY<[\s\S]*>20:00</);
});

test("only the settled interval resets a running key", async (t) => {
	const key = breakTimerKey(t);
	await key.show(25);
	await key.press();

	// Retyping the same number passes through "2" but settles on the interval already in use.
	key.configure("2");
	t.mock.timers.tick(1_000);
	key.configure("25");
	t.mock.timers.tick(2_000);
	assert.match(key.faces.at(-1)!, />FOCUS<[\s\S]*>24:57</);

	key.configure("30");
	t.mock.timers.tick(2_000);
	assert.match(key.faces.at(-1)!, />READY<[\s\S]*>30:00</);
});

test("a press starts the pending interval without a delayed reset", async (t) => {
	const key = breakTimerKey(t);
	await key.show(25);
	key.configure("3");
	key.configure("30");
	await key.press();
	t.mock.timers.tick(2_000);
	assert.match(key.faces.at(-1)!, />FOCUS<[\s\S]*>29:58</);
});

test("pressing a running timer during an edit pauses it until the new interval settles", async (t) => {
	const key = breakTimerKey(t);
	await key.show(25);
	await key.press();
	t.mock.timers.tick(13 * MINUTE);
	key.configure("30");
	await key.press();
	assert.match(key.faces.at(-1)!, />PAUSED<[\s\S]*>12:00</);
	t.mock.timers.tick(2_000);
	assert.match(key.faces.at(-1)!, />READY<[\s\S]*>30:00</);
});

test("a break timer hidden during title setup skips the obsolete draw", async (t) => {
	const key = breakTimerKey(t);
	const appearing = key.show(10);
	key.hide();
	await appearing;
	assert.equal(key.faces.length, 0);
	await key.show(10);
	assert.equal(key.faces.length, 1);
});
