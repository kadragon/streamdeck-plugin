import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { currentWindowSamples, projectExhaustion } from "../src/usage/burn-rate";
import { claudeSnapshotDir, herdrSnapshotPath, readClaudeUsage } from "../src/usage/claude";
import { readCodexUsage } from "../src/usage/codex";
import { defaultFetch, fetchCodexUsage, resetCodexUsageCache, type CodexApiFailure } from "../src/usage/codex-api";
import { NoUsageDataError, type UsageReading } from "../src/usage/types";

test("Claude reader rejects invalid percentage, timestamp, and reset values", async () => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "streamdeck-claude-"));
	try {
		await fs.writeFile(path.join(directory, "claude.json"), JSON.stringify({
			seven_day: { used_percentage: 20, resets_at: "2026-08-10T12:00:00.000Z" },
			updated_at: "not-a-date"
		}));
		await assert.rejects(() => readClaudeUsage(directory), NoUsageDataError);

		await fs.writeFile(path.join(directory, "claude.json"), JSON.stringify({
			seven_day: { used_percentage: 101, resets_at: "not-a-date" },
			updated_at: "2026-08-06T12:00:00.000Z"
		}));

		await assert.rejects(() => readClaudeUsage(directory), NoUsageDataError);

		await fs.writeFile(path.join(directory, "claude.json"), JSON.stringify({
			seven_day: { used_percentage: 20, resets_at: "not-a-date" },
			updated_at: "2026-08-06T12:00:00.000Z"
		}));
		await fs.writeFile(path.join(directory, "claude-history.jsonl"), [
			JSON.stringify({ seven_day: { used_percentage: 101 }, updated_at: "2026-08-06T11:00:00.000Z" }),
			JSON.stringify({ seven_day: { used_percentage: 10 }, updated_at: "2026-08-06T11:30:00.000Z" })
		].join("\n"));

		const reading = await readClaudeUsage(directory);
		assert.equal(reading.resetsAt, undefined);
		assert.deepEqual(reading.history, [{ at: new Date("2026-08-06T11:30:00.000Z"), usedPercent: 10 }]);
	} finally {
		await fs.rm(directory, { recursive: true, force: true });
	}
});

test("Claude reader uses the newest valid weekly snapshot from Herdr or the wrapper", async () => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "streamdeck-claude-"));
	try {
		const wrapper = path.join(directory, "claude.json");
		const herdr = path.join(directory, "account-usage-claude.json");
		const observed = Date.parse("2026-11-18T05:34:21.100Z") / 1000;
		const reset = Date.parse("2026-11-25T05:00:00Z") / 1000;
		const read = () => readClaudeUsage(directory, herdr);
		const writeWrapper = (updated_at: string) => fs.writeFile(wrapper, JSON.stringify({
			updated_at, seven_day: { used_percentage: 29 }
		}));
		const writeHerdr = (used: unknown, at: unknown) => fs.writeFile(herdr, JSON.stringify({
			used, reset, observed: at
		}));
		await writeWrapper("2026-10-12T00:29:50Z");
		await writeHerdr(1, observed);
		assert.deepEqual(await read(), {
			usedPercent: 1, observedAt: new Date(observed * 1000), resetsAt: new Date(reset * 1000), history: []
		});
		await fs.writeFile(path.join(directory, "claude-history.jsonl"), [
			{ updated_at: "2026-10-12T00:29:50Z", seven_day: { used_percentage: 29 } },
			{ updated_at: "2026-11-18T05:00:00Z", seven_day: { used_percentage: 1 } }
		].map((record) => JSON.stringify(record)).join("\n"));
		// Samples from before the current weekly window are dropped; current-window history is kept.
		assert.deepEqual((await read()).history, [{ at: new Date("2026-11-18T05:00:00Z"), usedPercent: 1 }]);
		await fs.unlink(wrapper);
		assert.equal((await read()).usedPercent, 1);
		await writeWrapper("2026-11-18T05:35:00Z");
		assert.equal((await read()).usedPercent, 29);
		await writeWrapper("2026-10-12T00:29:50Z");
		await writeHerdr(null, observed);
		assert.equal((await read()).usedPercent, 29);
		await writeHerdr(1, "invalid");
		assert.equal((await read()).usedPercent, 29);
	} finally {
		await fs.rm(directory, { recursive: true, force: true });
	}
});

test("Claude history excludes week-old samples without a reset", async () => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "streamdeck-claude-"));
	try {
		const record = (updated_at: string, used_percentage: number) =>
			JSON.stringify({ updated_at, seven_day: { used_percentage } });
		const history = path.join(directory, "claude-history.jsonl");
		const latest = record("2026-12-26T12:00:00Z", 60);
		await fs.writeFile(path.join(directory, "claude.json"), latest);
		const old = [record("2026-12-18T12:00:00Z", 10), record("2026-12-19T12:00:00Z", 20)];
		await fs.writeFile(history, [...old, latest].join("\n"));

		const reading = await readClaudeUsage(directory);
		assert.equal(reading.usedPercent, 60);
		assert.equal(projectExhaustion(reading, reading.observedAt), undefined);

		await fs.writeFile(history, [...old, record("2026-12-26T11:00:00Z", 55), latest].join("\n"));
		assert.equal(projectExhaustion(await readClaudeUsage(directory), reading.observedAt)?.percentPerHour, 5);
	} finally {
		await fs.rm(directory, { recursive: true, force: true });
	}
});

test("Claude history respects an elapsed reset when the latest snapshot omits it", async () => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "streamdeck-claude-"));
	try {
		const reset = "2026-12-01T11:50:00Z";
		const before = { updated_at: "2026-12-01T11:40:00Z", seven_day: { used_percentage: 2, resets_at: reset } };
		const latest = { updated_at: "2026-12-01T12:00:00Z", seven_day: { used_percentage: 3 } };
		const history = path.join(directory, "claude-history.jsonl");
		await fs.writeFile(path.join(directory, "claude.json"), JSON.stringify(latest));
		await fs.writeFile(history, [before, latest].map((record) => JSON.stringify(record)).join("\n"));

		const reading = await readClaudeUsage(directory);
		assert.equal(projectExhaustion(reading, reading.observedAt), undefined);
		assert.equal(reading.usedPercent, 3);
		assert.equal(reading.resetsAt, undefined);

		const boundary = { updated_at: reset, seven_day: { used_percentage: 2.5 } };
		await fs.writeFile(history, [before, boundary, latest].map((record) => JSON.stringify(record)).join("\n"));
		assert.deepEqual((await readClaudeUsage(directory)).history, [
			{ at: new Date(reset), usedPercent: 2.5 },
			{ at: reading.observedAt, usedPercent: 3 }
		]);
	} finally {
		await fs.rm(directory, { recursive: true, force: true });
	}
});

test("Claude wrapper keeps the last weekly observation when the percentage is missing or invalid", async () => {
	const home = await fs.mkdtemp(path.join(os.tmpdir(), "streamdeck-claude-wrapper-"));
	try {
		// A stand-in for claude-hud that records the stdin the wrapper forwards.
		const hud = path.join(home, ".claude", "plugins", "cache", "test", "claude-hud", "1.0.0", "dist");
		const forwarded = path.join(home, "forwarded.json");
		await fs.mkdir(hud, { recursive: true });
		await fs.writeFile(path.join(hud, "index.js"),
			`require("node:fs").writeFileSync(${JSON.stringify(forwarded)}, require("node:fs").readFileSync(0));`);

		const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
		delete env.CLAUDE_CONFIG_DIR;
		const render = async (rateLimits: unknown, suffix = "") => {
			const input = JSON.stringify({ model: { display_name: "Claude" }, rate_limits: rateLimits }, null, 2) + suffix;
			const result = spawnSync("bash", ["scripts/statusline-usage-snapshot.sh"], { env, input, encoding: "utf8" });
			assert.equal(result.status, 0, result.stderr);
			assert.equal(await fs.readFile(forwarded, "utf8"), input);
			return readClaudeUsage(path.join(home, ".claude", "ai-usage"));
		};

		const nowSeconds = Math.floor(Date.now() / 1000);
		const fiveHour = { used_percentage: 12, resets_at: nowSeconds + 3600 };
		const both = await render({ five_hour: fiveHour, seven_day: { used_percentage: 40, resets_at: nowSeconds + 86400 } });
		assert.equal(both.usedPercent, 40);
		assert.deepEqual(await render({ five_hour: fiveHour }, "\n\n"), both);

		const history = path.join(home, ".claude", "ai-usage", "claude-history.jsonl");
		const original = await fs.readFile(history, "utf8");
		const repeated = await render({ seven_day: { used_percentage: 40, resets_at: nowSeconds + 86400 } });
		assert.equal(await fs.readFile(history, "utf8"), original);
		for (const used_percentage of [101, -1, "50"]) {
			assert.deepEqual(await render({ seven_day: { used_percentage } }), repeated);
		}
		assert.equal(await fs.readFile(history, "utf8"), original);
		assert.equal((await render({ seven_day: { used_percentage: 0 } })).usedPercent, 0);
	} finally {
		await fs.rm(home, { recursive: true, force: true });
	}
});

test("Claude reader finds what the wrapper writes under the same CLAUDE_CONFIG_DIR", async () => {
	const configDir = await fs.mkdtemp(path.join(os.tmpdir(), "streamdeck-claude-config-"));
	try {
		const input = JSON.stringify({ rate_limits: { seven_day: { used_percentage: 37, resets_at: Math.floor(Date.now() / 1000) + 86400 } } });
		const env = { ...process.env, CLAUDE_CONFIG_DIR: configDir };
		const result = spawnSync("bash", ["scripts/statusline-usage-snapshot.sh"], { env, input, encoding: "utf8" });
		assert.equal(result.status, 0, result.stderr);

		const reading = await readClaudeUsage(claudeSnapshotDir(configDir));
		assert.equal(reading.usedPercent, 37);
		assert.deepEqual(reading.history, [{ at: reading.observedAt, usedPercent: 37 }]);
	} finally {
		await fs.rm(configDir, { recursive: true, force: true });
	}
});

test("Claude directory setting expands the home shorthand and treats blank as unset", () => {
	const expected = path.join(os.homedir(), ".claude-work", "ai-usage");
	assert.equal(claudeSnapshotDir(" ~/.claude-work "), expected);
	assert.equal(claudeSnapshotDir(path.join(os.homedir(), ".claude-work")), expected);
	assert.equal(claudeSnapshotDir("~"), path.join(os.homedir(), "ai-usage"));
	assert.equal(claudeSnapshotDir("  "), undefined);
	assert.equal(claudeSnapshotDir(undefined), undefined);
});

test("Herdr snapshot path honours HERDR_APP_HOME before the default app home", () => {
	const custom = path.join(os.tmpdir(), "herdr-home");
	assert.equal(herdrSnapshotPath({ HERDR_APP_HOME: custom }), path.join(custom, "data", "account-usage-claude.json"));
	const fallback = path.join(os.homedir(), ".config", "herdr-app", "data", "account-usage-claude.json");
	assert.equal(herdrSnapshotPath({ HERDR_APP_HOME: "" }), fallback);
	assert.equal(herdrSnapshotPath({}), fallback);
});

test("Codex reader drops invalid observations and preserves valid reset time", async () => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "streamdeck-codex-"));
	try {
		const rollout = path.join(directory, "rollout-2026-08-06T12-00-00-test.jsonl");
		const record = (usedPercent: number, timestamp: string, resetsAt: number | string) => JSON.stringify({
			timestamp,
			payload: {
				rate_limits: {
					primary: { used_percent: usedPercent, window_minutes: 10080, resets_at: resetsAt }
				}
			}
		});
		await fs.writeFile(rollout, [
			record(101, "2026-08-06T11:00:00.000Z", "bad"),
			record(20, "2026-08-06T12:00:00.000Z", Math.floor(Date.parse("2026-08-10T12:00:00.000Z") / 1000))
		].join("\n"));

		// A path that does not exist keeps the endpoint out of a rollout-only case: with no readable
		// credentials the reader never reaches the network.
		const reading = await readCodexUsage(directory, { now: NOW, authPath: path.join(directory, "absent-auth.json") });
		assert.equal(reading.usedPercent, 20);
		assert.equal(reading.observedAt.toISOString(), "2026-08-06T12:00:00.000Z");
		assert.equal(reading.resetsAt?.toISOString(), "2026-08-10T12:00:00.000Z");
	} finally {
		await fs.rm(directory, { recursive: true, force: true });
	}
});

const NOW = new Date("2026-08-10T00:00:00.000Z");

/** Builds a JWT-shaped access token whose `exp` claim the reader can inspect without a network call. */
function accessToken(expiresAt: Date): string {
	const payload = Buffer.from(JSON.stringify({ exp: Math.floor(expiresAt.getTime() / 1000) }), "utf8").toString("base64url");
	return `header.${payload}.signature`;
}

/** Writes an `auth.json` in the Codex CLI's own shape and returns its path. */
async function writeAuth(directory: string, expiresAt: Date): Promise<string> {
	const authPath = path.join(directory, "auth.json");
	await fs.writeFile(authPath, JSON.stringify({ tokens: { access_token: accessToken(expiresAt), account_id: "acct-1" } }));
	return authPath;
}

/** Writes one rollout observation, so the API path can be tested against a known history. */
async function writeRollout(directory: string, usedPercent: number, timestamp: string, resetsAt?: string): Promise<void> {
	await fs.writeFile(path.join(directory, "rollout-2026-08-06T12-00-00-test.jsonl"), JSON.stringify({
		timestamp,
		payload: {
			rate_limits: {
				primary: {
					used_percent: usedPercent,
					window_minutes: 10080,
					...(resetsAt === undefined ? {} : { resets_at: Math.floor(Date.parse(resetsAt) / 1000) })
				}
			}
		}
	}));
}

/** A `fetch` stand-in that answers with a fixed status and body, recording calls and body cancellation. */
function stubFetch(status: number, body: unknown): typeof fetch & { calls: number; bodyCancelled: boolean; url?: string; init?: RequestInit } {
	const state: { calls: number; bodyCancelled: boolean; url?: string; init?: RequestInit } = { calls: 0, bodyCancelled: false };
	const impl = async (input: string, init: RequestInit): Promise<Response> => {
		state.calls += 1;
		state.url = input;
		state.init = init;
		return {
			ok: status >= 200 && status < 300,
			status,
			body: { cancel: async () => void (state.bodyCancelled = true) },
			json: async () => body
		} as unknown as Response;
	};

	Object.defineProperty(impl, "calls", { get: () => state.calls });
	Object.defineProperty(impl, "bodyCancelled", { get: () => state.bodyCancelled });
	Object.defineProperty(impl, "url", { get: () => state.url });
	Object.defineProperty(impl, "init", { get: () => state.init });
	return impl as unknown as typeof fetch & { calls: number; bodyCancelled: boolean; url?: string; init?: RequestInit };
}

/** Shifts the caller's clock, so cache and backoff behaviour can be tested without waiting. */
function later(from: Date, seconds: number): Date {
	return new Date(from.getTime() + seconds * 1000);
}

/** The usage endpoint's response shape, with the windows the test cares about. */
function usageBody(windows: { primary?: unknown; secondary?: unknown }): unknown {
	return { rate_limit: { primary_window: windows.primary ?? null, secondary_window: windows.secondary ?? null } };
}

async function withCodexDirectory(body: (directory: string) => Promise<void>): Promise<void> {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "streamdeck-codex-api-"));
	// The API outcome is memoised in module state, so one case's answer would otherwise serve the next.
	resetCodexUsageCache();
	try {
		await body(directory);
	} finally {
		await fs.rm(directory, { recursive: true, force: true });
	}
}

test("Codex API reading wins over the rollout and keeps rollout observations as history", async () => {
	await withCodexDirectory(async (directory) => {
		const authPath = await writeAuth(directory, new Date("2026-08-20T00:00:00.000Z"));
		await writeRollout(directory, 20, "2026-08-09T23:00:00.000Z");

		const fetchImpl = stubFetch(200, usageBody({
			primary: { used_percent: 42, limit_window_seconds: 604800, reset_at: Math.floor(Date.parse("2026-08-14T00:00:00.000Z") / 1000) }
		}));

		const reading = await readCodexUsage(directory, { now: NOW, authPath, fetchImpl });
		assert.equal(reading.usedPercent, 42);
		assert.equal(reading.observedAt.getTime(), NOW.getTime());
		assert.equal(reading.resetsAt?.toISOString(), "2026-08-14T00:00:00.000Z");
		assert.deepEqual(reading.history, [{ at: new Date("2026-08-09T23:00:00.000Z"), usedPercent: 20 }]);
	});
});

test("Codex API reading keeps the rollout reset time when the endpoint omits one", async () => {
	for (const reset_at of [undefined, "not-a-timestamp"]) {
		await withCodexDirectory(async (directory) => {
			const authPath = await writeAuth(directory, new Date("2026-08-20T00:00:00.000Z"));
			await writeRollout(directory, 20, "2026-08-09T00:00:00.000Z", "2026-08-13T00:00:00.000Z");

			const fetchImpl = stubFetch(200, usageBody({ primary: { used_percent: 42, limit_window_seconds: 604800, reset_at } }));
			const reading = await readCodexUsage(directory, { now: NOW, authPath, fetchImpl });
			assert.equal(reading.usedPercent, 42);
			assert.equal(reading.resetsAt?.toISOString(), "2026-08-13T00:00:00.000Z");
		});
	}
});

test("Codex API reading ignores a rollout reset time that has already passed", async () => {
	await withCodexDirectory(async (directory) => {
		const authPath = await writeAuth(directory, new Date("2026-08-20T00:00:00.000Z"));
		await writeRollout(directory, 20, "2026-08-01T00:00:00.000Z", "2026-08-02T00:00:00.000Z");

		const fetchImpl = stubFetch(200, usageBody({ primary: { used_percent: 42, limit_window_seconds: 604800 } }));
		const reading = await readCodexUsage(directory, { now: NOW, authPath, fetchImpl });
		assert.equal(reading.usedPercent, 42);
		assert.equal(reading.resetsAt, undefined);
	});
});

test("Codex API reading drops rollout samples older than the lookback window", async () => {
	await withCodexDirectory(async (directory) => {
		const authPath = await writeAuth(directory, new Date("2026-08-20T00:00:00.000Z"));
		await writeRollout(directory, 20, "2026-08-04T00:00:00.000Z");

		const fetchImpl = stubFetch(200, usageBody({ primary: { used_percent: 95, limit_window_seconds: 604800 } }));
		const reading = await readCodexUsage(directory, { now: NOW, authPath, fetchImpl });
		assert.equal(reading.usedPercent, 95);
		assert.deepEqual(reading.history, []);
		assert.equal(projectExhaustion(reading, NOW), undefined);
	});
});

for (const live of [true, false]) {
	const source = live ? "API" : "rollout";

	test(`Codex ${source} excludes pre-reset samples even when the percentage rises`, async () => {
		await withCodexDirectory(async (directory) => {
			const start = later(NOW, -600);
			const reset = later(start, 604800);
			await writeSession(directory, 22, [[2, later(start, -600).toISOString()]]);
			const authPath = live ? await writeAuth(directory, reset) : path.join(directory, "absent-auth.json");
			const fetchImpl = stubFetch(200, usageBody({
				primary: { used_percent: 3, limit_window_seconds: 604800, reset_at: reset.getTime() / 1000 }
			}));
			if (!live) {
				await writeRollout(directory, 3, NOW.toISOString(), reset.toISOString());
			}

			const read = () => readCodexUsage(directory, { now: NOW, authPath, fetchImpl });
			const reading = await read();
			assert.equal(reading.usedPercent, 3);
			assert.deepEqual(reading.resetsAt, reset);
			assert.equal(projectExhaustion(reading, NOW), undefined);

			await writeSession(directory, 23, [[1, start.toISOString()]]);
			const current = await read();
			assert.deepEqual(current.history, [{ at: start, usedPercent: 1 }]);
			assert.equal(projectExhaustion(current, NOW)?.percentPerHour, 12);
		});
	});

	test(`Codex ${source} respects an elapsed rollout reset when the next reset is missing`, async () => {
		await withCodexDirectory(async (directory) => {
			await writeRollout(directory, 2, later(NOW, -1200).toISOString(), later(NOW, -600).toISOString());
			const authPath = live ? await writeAuth(directory, later(NOW, 3600)) : path.join(directory, "absent-auth.json");
			const fetchImpl = stubFetch(200, usageBody({ primary: { used_percent: 3, limit_window_seconds: 604800 } }));
			if (!live) {
				await writeSession(directory, 23, [[3, NOW.toISOString()]]);
			}

			const reading = await readCodexUsage(directory, { now: NOW, authPath, fetchImpl });
			assert.equal(reading.resetsAt, undefined);
			assert.deepEqual(reading.history, []);
		});
	});
}

test("Codex API is re-polled at most once a minute", async () => {
	await withCodexDirectory(async (directory) => {
		const authPath = await writeAuth(directory, new Date("2026-08-20T00:00:00.000Z"));
		await writeRollout(directory, 20, "2026-08-09T23:00:00.000Z");

		const fetchImpl = stubFetch(200, usageBody({ primary: { used_percent: 42, limit_window_seconds: 604800 } }));
		await readCodexUsage(directory, { now: NOW, authPath, fetchImpl });
		assert.equal(fetchImpl.calls, 1);

		const cached = await readCodexUsage(directory, { now: later(NOW, 30), authPath, fetchImpl });
		assert.equal(fetchImpl.calls, 1);
		assert.equal(cached.usedPercent, 42);

		await readCodexUsage(directory, { now: later(NOW, 61), authPath, fetchImpl });
		assert.equal(fetchImpl.calls, 2);
	});
});

test("Codex cache hits cannot extend a short burn sample or borrow a later rollout", async () => {
	await withCodexDirectory(async (directory) => {
		const authPath = await writeAuth(directory, later(NOW, 3600));
		const fetchImpl = stubFetch(200, usageBody({ primary: { used_percent: 25, limit_window_seconds: 604800 } }));
		const read = (now: Date) => readCodexUsage(directory, { now, authPath, fetchImpl });
		await writeRollout(directory, 20, later(NOW, -570).toISOString());

		assert.equal(projectExhaustion(await read(NOW), NOW), undefined);
		const after = later(NOW, 30);
		const cached = await read(after);
		assert.equal(projectExhaustion(cached, after), undefined);
		assert.deepEqual(cached.observedAt, NOW);

		await writeRollout(directory, 26, after.toISOString(), later(NOW, 3600).toISOString());
		const reused = await read(later(NOW, 45));
		assert.equal(reused.usedPercent, 25);
		assert.deepEqual(reused.history, []);
		assert.equal(reused.resetsAt, undefined);
		assert.equal(fetchImpl.calls, 1);

		const refreshed = await read(later(NOW, 61));
		assert.deepEqual(refreshed.observedAt, later(NOW, 61));
		assert.deepEqual(refreshed.history, [{ at: after, usedPercent: 26 }]);
		assert.deepEqual(refreshed.resetsAt, later(NOW, 3600));
	});
});

test("Codex cached countdown survives the old rollout leaving the scan", async () => {
	await withCodexDirectory(async (directory) => {
		const authPath = await writeAuth(directory, later(NOW, 3600));
		const fetchImpl = stubFetch(200, usageBody({ primary: { used_percent: 25, limit_window_seconds: 604800 } }));
		const read = (now: Date) => readCodexUsage(directory, { now, authPath, fetchImpl });
		const oldReset = later(NOW, 3 * 86400);
		const newReset = later(NOW, 4 * 86400);
		await writeSession(directory, 10, [[20, later(NOW, -13 * 3600).toISOString(), oldReset]]);
		assert.deepEqual((await read(NOW)).resetsAt, oldReset);

		await writeSession(directory, 23, [[26, later(NOW, 20).toISOString(), newReset]]);
		const cached = await read(later(NOW, 30));
		assert.deepEqual(cached.resetsAt, oldReset);
		assert.deepEqual(cached.history, []);
		assert.equal(fetchImpl.calls, 1);

		assert.deepEqual((await read(later(NOW, 61))).resetsAt, newReset);
		assert.equal(fetchImpl.calls, 2);
	});
});

test("Codex API backs off after a failure and cancels the unread body", async () => {
	await withCodexDirectory(async (directory) => {
		const authPath = await writeAuth(directory, new Date("2026-08-20T00:00:00.000Z"));
		await writeRollout(directory, 20, "2026-08-09T23:00:00.000Z");

		const fetchImpl = stubFetch(401, { detail: "unauthorized" });
		await readCodexUsage(directory, { now: NOW, authPath, fetchImpl });
		assert.equal(fetchImpl.calls, 1);
		assert.equal(fetchImpl.bodyCancelled, true);

		// One failure doubles the wait, so a retry a minute later is still held back.
		await readCodexUsage(directory, { now: later(NOW, 61), authPath, fetchImpl });
		assert.equal(fetchImpl.calls, 1);

		const reading = await readCodexUsage(directory, { now: later(NOW, 121), authPath, fetchImpl });
		assert.equal(fetchImpl.calls, 2);
		assert.equal(reading.usedPercent, 20);

		// Two failures hold retries for four minutes. A success restores the one-minute interval.
		const recovered = stubFetch(200, usageBody({ primary: { used_percent: 31, limit_window_seconds: 604800 } }));
		const read = (seconds: number) => readCodexUsage(directory, { now: later(NOW, seconds), authPath, fetchImpl: recovered });
		assert.equal((await read(121 + 239)).usedPercent, 20);
		assert.equal(recovered.calls, 0);
		assert.equal((await read(121 + 240)).usedPercent, 31);
		assert.equal(recovered.calls, 1);
		await read(121 + 240 + 60);
		assert.equal(recovered.calls, 2);
	});
});

/** A `fetch` stand-in whose answer the test releases by hand, so reads can be made to overlap. */
function heldFetch(): { fetchImpl: typeof fetch; answer: (response: Response) => void; started: Promise<void> } {
	const started = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<Response>();
	const fetchImpl = (() => {
		started.resolve();
		return answer.promise;
	}) as typeof fetch;
	return { fetchImpl, answer: answer.resolve, started: started.promise };
}

test("overlapping Codex API reads share one request and its answer", async () => {
	await withCodexDirectory(async (directory) => {
		const authPath = await writeAuth(directory, new Date("2026-08-20T00:00:00.000Z"));
		const held = heldFetch();
		const other = stubFetch(200, usageBody({ primary: { used_percent: 7, limit_window_seconds: 604800 } }));

		const first = fetchCodexUsage({ now: NOW, authPath, fetchImpl: held.fetchImpl });
		await held.started;
		const second = fetchCodexUsage({ now: later(NOW, 1), authPath, fetchImpl: other });
		held.answer(Response.json(usageBody({ primary: { used_percent: 42, limit_window_seconds: 604800 } })));

		assert.deepEqual((await Promise.all([first, second])).map((usage) => usage?.usedPercent), [42, 42]);
		assert.deepEqual((await second)?.at, NOW);
		assert.equal(other.calls, 0);

		// The shared request is over, so the next minute asks again instead of replaying it.
		const next = await fetchCodexUsage({ now: later(NOW, 61), authPath, fetchImpl: other });
		assert.equal(next?.usedPercent, 7);
		assert.equal(other.calls, 1);
	});
});

test("overlapping Codex API reads report a shared failure once and back off once", async () => {
	await withCodexDirectory(async (directory) => {
		const authPath = await writeAuth(directory, new Date("2026-08-20T00:00:00.000Z"));
		const held = heldFetch();
		const other = stubFetch(200, usageBody({ primary: { used_percent: 7, limit_window_seconds: 604800 } }));
		const failures: CodexApiFailure[] = [];
		const onFailure = (failure: CodexApiFailure): void => void failures.push(failure);

		const first = fetchCodexUsage({ now: NOW, authPath, fetchImpl: held.fetchImpl, onFailure });
		await held.started;
		const second = fetchCodexUsage({ now: NOW, authPath, fetchImpl: other, onFailure });
		held.answer(new Response(null, { status: 503 }));

		assert.deepEqual(await Promise.all([first, second]), [undefined, undefined]);
		assert.deepEqual(failures, [{ kind: "http-error", status: 503 }]);

		// One failed request, so one step of backoff: held back at 119 s, asked again at 121 s.
		assert.equal(await fetchCodexUsage({ now: later(NOW, 119), authPath, fetchImpl: other }), undefined);
		assert.equal(other.calls, 0);
		assert.equal((await fetchCodexUsage({ now: later(NOW, 121), authPath, fetchImpl: other }))?.usedPercent, 7);
	});
});

test("Codex API falls back to the rollout when the proxy environment is malformed", async () => {
	await withCodexDirectory(async (directory) => {
		const authPath = await writeAuth(directory, new Date("2026-08-20T00:00:00.000Z"));
		await writeRollout(directory, 20, "2026-08-09T23:00:00.000Z");

		const previous = process.env.HTTPS_PROXY;
		process.env.HTTPS_PROXY = "not a url";
		try {
			const reading = await readCodexUsage(directory, { now: NOW, authPath });
			assert.equal(reading.usedPercent, 20);
			assert.equal(reading.observedAt.toISOString(), "2026-08-09T23:00:00.000Z");
		} finally {
			if (previous === undefined) {
				delete process.env.HTTPS_PROXY;
			} else {
				process.env.HTTPS_PROXY = previous;
			}
		}
	});
});

test("Codex API picks the window closest to a week", async () => {
	await withCodexDirectory(async (directory) => {
		const authPath = await writeAuth(directory, new Date("2026-08-20T00:00:00.000Z"));
		await writeRollout(directory, 20, "2026-08-09T00:00:00.000Z");

		const fetchImpl = stubFetch(200, usageBody({
			primary: { used_percent: 90, limit_window_seconds: 86400 },
			secondary: { used_percent: 33, limit_window_seconds: 604800 }
		}));

		const reading = await readCodexUsage(directory, { now: NOW, authPath, fetchImpl });
		assert.equal(reading.usedPercent, 33);
	});
});

test("Codex rollout picks the window closest to a week and ignores burst windows", async () => {
	await withCodexDirectory(async (directory) => {
		const read = async (primary: unknown, secondary?: unknown) => {
			await fs.writeFile(path.join(directory, "rollout-2026-08-06T12-00-00-test.jsonl"), JSON.stringify({
				timestamp: "2026-08-09T00:00:00.000Z",
				payload: { rate_limits: { primary, secondary } }
			}));
			return readCodexUsage(directory, { now: NOW, authPath: path.join(directory, "absent-auth.json") });
		};
		const daily = { used_percent: 90, window_minutes: 1440 };
		const weekly = { used_percent: 33, window_minutes: 10080 };

		assert.equal((await read(daily, weekly)).usedPercent, 33);
		assert.equal((await read(weekly, daily)).usedPercent, 33);
		// A day is the shortest window that counts; anything below it is a burst limit.
		assert.equal((await read(null, daily)).usedPercent, 90);
		await assert.rejects(() => read({ used_percent: 5, window_minutes: 1439 }, { used_percent: 5 }), NoUsageDataError);
	});
});

/** Writes a rollout started at `startHour` on 2026-08-09 and last written with its newest observation. */
async function writeSession(directory: string, startHour: number, observations: [usedPercent: number, timestamp: string, reset?: Date][]): Promise<void> {
	const file = path.join(directory, `rollout-2026-08-09T${String(startHour).padStart(2, "0")}-00-00-test.jsonl`);
	await fs.writeFile(file, observations.map(([usedPercent, timestamp, reset]) => JSON.stringify({
		timestamp,
		payload: { rate_limits: { primary: { used_percent: usedPercent, window_minutes: 10080, resets_at: reset?.toISOString() } } }
	})).join("\n"));
	const writtenAt = new Date(observations[observations.length - 1][1]);
	await fs.utimes(file, writtenAt, writtenAt);
}

test("Codex rollout re-reads an older session that keeps growing after a newer one started", async () => {
	await withCodexDirectory(async (directory) => {
		const read = () => readCodexUsage(directory, { now: NOW, authPath: path.join(directory, "absent-auth.json") });
		await writeSession(directory, 8, [[10, "2026-08-09T08:30:00.000Z"]]);
		await writeSession(directory, 9, [[11, "2026-08-09T09:00:00.000Z"]]);
		assert.equal((await read()).usedPercent, 11);

		await writeSession(directory, 8, [[10, "2026-08-09T08:30:00.000Z"], [30, "2026-08-09T09:30:00.000Z"]]);
		assert.equal((await read()).usedPercent, 30);
	});
});

test("Codex rollout finds a resumed session behind twelve later-started ones", async () => {
	await withCodexDirectory(async (directory) => {
		await writeSession(directory, 0, [[50, "2026-08-09T20:00:00.000Z"]]);
		for (let hour = 1; hour <= 12; hour++) {
			await writeSession(directory, hour, [[5, `2026-08-09T${String(hour).padStart(2, "0")}:30:00.000Z`]]);
		}

		const reading = await readCodexUsage(directory, { now: NOW, authPath: path.join(directory, "absent-auth.json") });
		assert.equal(reading.usedPercent, 50);
	});
});

test("Codex rollout keeps recent samples of other sessions when a resumed one spans a long gap", async () => {
	await withCodexDirectory(async (directory) => {
		await writeSession(directory, 1, [[5, "2026-08-09T01:00:00.000Z"], [30, "2026-08-09T20:00:00.000Z"]]);
		await writeSession(directory, 18, [[20, "2026-08-09T18:30:00.000Z"], [28, "2026-08-09T19:30:00.000Z"]]);

		const reading = await readCodexUsage(directory, { now: NOW, authPath: path.join(directory, "absent-auth.json") });
		assert.equal(reading.usedPercent, 30);
		assert.deepEqual(reading.history.map((sample) => sample.usedPercent), [20, 28]);
	});
});

test("Codex burn rate includes a separate session exactly twelve hours earlier", async () => {
	await withCodexDirectory(async (directory) => {
		await writeSession(directory, 8, [[6, "2026-08-09T08:00:00Z"]]);
		await writeSession(directory, 20, [[30, "2026-08-09T20:00:00Z"]]);

		const reading = await readCodexUsage(directory, { now: NOW, authPath: path.join(directory, "absent-auth.json") });
		assert.equal(projectExhaustion(reading, NOW)?.percentPerHour, 2);
	});
});

test("Codex burn rate keeps the recent two-hour pace when an older session was faster", async () => {
	await withCodexDirectory(async (directory) => {
		const reset = later(NOW, 3600);
		await writeSession(directory, 17, [[6, "2026-08-09T17:00:00Z", reset]]);
		await writeSession(directory, 18, [[20, "2026-08-09T18:00:00Z", reset], [30, "2026-08-09T20:00:00Z", reset]]);

		const reading = await readCodexUsage(directory, { now: NOW, authPath: path.join(directory, "absent-auth.json") });
		assert.equal(projectExhaustion(reading, NOW)?.percentPerHour, 5);
	});
});

test("Codex rollout burn rate ignores a resumed session's day-old sample", async () => {
	await withCodexDirectory(async (directory) => {
		await writeSession(directory, 1, [[10, "2026-08-08T10:00:00.000Z"], [25, "2026-08-09T19:00:00.000Z"]]);
		await writeSession(directory, 18, [[20, "2026-08-09T18:00:00.000Z"], [30, "2026-08-09T20:00:00.000Z"]]);

		const reading = await readCodexUsage(directory, { now: NOW, authPath: path.join(directory, "absent-auth.json") });
		assert.equal(projectExhaustion(reading, NOW)?.percentPerHour, 5);
	});
});

test("Codex rollout scan is not cut short by a resumed session's day-old sample", async () => {
	await withCodexDirectory(async (directory) => {
		await writeSession(directory, 1, [[10, "2026-08-08T10:00:00.000Z"], [29, "2026-08-09T19:50:00.000Z"], [30, "2026-08-09T20:00:00.000Z"]]);
		await writeSession(directory, 17, [[15, "2026-08-09T17:00:00.000Z"], [18, "2026-08-09T17:30:00.000Z"]]);

		const reading = await readCodexUsage(directory, { now: NOW, authPath: path.join(directory, "absent-auth.json") });
		assert.deepEqual(reading.history.map((sample) => sample.usedPercent), [15, 18, 29]);
	});
});

for (const live of [true, false]) {
	test(`Codex scan keeps other sessions after a reset reported by the ${live ? "API alone" : "rollout"}`, async () => {
		await withCodexDirectory(async (directory) => {
			const reset = later(NOW, 163 * 3600);
			await writeSession(directory, 14, [[2, "2026-08-09T14:00:00Z"], [40, NOW.toISOString(), live ? undefined : reset]]);
			await writeSession(directory, 20, [[5, "2026-08-09T20:00:00Z"], [20, "2026-08-09T21:00:00Z"]]);

			const authPath = live ? await writeAuth(directory, reset) : path.join(directory, "absent-auth.json");
			const fetchImpl = stubFetch(200, usageBody({
				primary: { used_percent: 40, limit_window_seconds: 604800, reset_at: reset.getTime() / 1000 }
			}));
			const reading = await readCodexUsage(directory, { now: NOW, authPath, fetchImpl });
			assert.equal(projectExhaustion(reading, NOW)?.percentPerHour, 8.75);
		});
	});
}

test("Codex rollout scan retries a failed read even when the files stay idle", async (t) => {
	await withCodexDirectory(async (directory) => {
		const read = () => readCodexUsage(directory, { now: NOW, authPath: path.join(directory, "absent-auth.json") });
		await writeSession(directory, 8, [[10, "2026-08-09T08:30:00.000Z"]]);
		await writeSession(directory, 9, [[95, "2026-08-09T09:00:00.000Z"]]);

		// The newest rollout is scanned first and is temporarily unavailable.
		const open = t.mock.method(fs, "open");
		open.mock.mockImplementationOnce(async () => { throw new Error("file busy"); });
		assert.equal((await read()).usedPercent, 10);
		assert.equal((await read()).usedPercent, 95);
		const opens = open.mock.callCount();
		assert.equal((await read()).usedPercent, 95);
		assert.equal(open.mock.callCount(), opens);
	});
});

test("Codex rollout tails are not re-read while every session is idle", async (t) => {
	await withCodexDirectory(async (directory) => {
		const read = () => readCodexUsage(directory, { now: NOW, authPath: path.join(directory, "absent-auth.json") });
		await writeSession(directory, 8, [[10, "2026-08-09T08:30:00.000Z"]]);
		await writeSession(directory, 9, [[11, "2026-08-09T09:00:00.000Z"]]);

		const open = t.mock.method(fs, "open");
		await read();
		assert.equal(open.mock.callCount(), 2);
		await read();
		assert.equal(open.mock.callCount(), 2);
	});
});

test("Codex API falls back to the rollout when the weekly window is unusable", async () => {
	await withCodexDirectory(async (directory) => {
		const authPath = await writeAuth(directory, new Date("2026-08-20T00:00:00.000Z"));
		await writeRollout(directory, 20, "2026-08-09T00:00:00.000Z");

		for (const primary of [
			{ used_percent: null, limit_window_seconds: 604800 },
			{ used_percent: Number.NaN, limit_window_seconds: 604800 },
			{ used_percent: 101, limit_window_seconds: 604800 },
			{ used_percent: 95 }
		]) {
			// Each invalid window must reach the reader outside the previous failure's backoff.
			resetCodexUsageCache();
			const fetchImpl = stubFetch(200, usageBody({ primary }));
			const reading = await readCodexUsage(directory, { now: NOW, authPath, fetchImpl });
			assert.equal(fetchImpl.calls, 1);
			assert.equal(reading.usedPercent, 20);
			assert.equal(reading.observedAt.toISOString(), "2026-08-09T00:00:00.000Z");
		}
	});
});

test("Codex API is never called with an expired access token", async () => {
	await withCodexDirectory(async (directory) => {
		const authPath = await writeAuth(directory, new Date("2026-08-01T00:00:00.000Z"));
		await writeRollout(directory, 20, "2026-08-09T00:00:00.000Z");

		const fetchImpl = stubFetch(200, usageBody({ primary: { used_percent: 42, limit_window_seconds: 604800 } }));
		const reading = await readCodexUsage(directory, { now: NOW, authPath, fetchImpl });
		assert.equal(reading.usedPercent, 20);
		assert.equal(fetchImpl.calls, 0);
	});
});

test("Codex API failure never escapes as an exception", async () => {
	await withCodexDirectory(async (directory) => {
		const authPath = await writeAuth(directory, new Date("2026-08-20T00:00:00.000Z"));
		await writeRollout(directory, 20, "2026-08-09T00:00:00.000Z");

		const timingOut = (async () => {
			throw new Error("The operation was aborted due to timeout");
		}) as unknown as typeof fetch;

		const reading = await readCodexUsage(directory, { now: NOW, authPath, fetchImpl: timingOut });
		assert.equal(reading.usedPercent, 20);
	});
});

test("Codex API alone yields a reading when no rollout exists", async () => {
	await withCodexDirectory(async (directory) => {
		const authPath = await writeAuth(directory, new Date("2026-08-20T00:00:00.000Z"));
		const sessionsDir = path.join(directory, "missing-sessions");

		const fetchImpl = stubFetch(200, usageBody({ primary: { used_percent: 42, limit_window_seconds: 604800 } }));
		const reading = await readCodexUsage(sessionsDir, { now: NOW, authPath, fetchImpl });
		assert.equal(reading.usedPercent, 42);
		assert.deepEqual(reading.history, []);

		// Without this the memoised success above is re-served and the rollout-only path is never taken.
		resetCodexUsageCache();
		await assert.rejects(
			() => readCodexUsage(sessionsDir, { now: NOW, authPath: path.join(directory, "absent-auth.json") }),
			NoUsageDataError
		);
	});
});

test("Codex API request carries the endpoint URL, the CLI's identity, and no cross-origin redirect", async () => {
	await withCodexDirectory(async (directory) => {
		const authPath = await writeAuth(directory, new Date("2026-08-20T00:00:00.000Z"));
		await writeRollout(directory, 20, "2026-08-09T00:00:00.000Z");

		const fetchImpl = stubFetch(200, usageBody({ primary: { used_percent: 42, limit_window_seconds: 604800 } }));
		await readCodexUsage(directory, { now: NOW, authPath, fetchImpl });

		assert.equal(fetchImpl.url, "https://chatgpt.com/backend-api/wham/usage");
		assert.equal(fetchImpl.init?.method, "GET");
		// A redirect would hand `chatgpt-account-id` to whatever host answered; `authorization` is the
		// only header the platform strips on its own.
		assert.equal(fetchImpl.init?.redirect, "error");

		const headers = fetchImpl.init?.headers as Record<string, string>;
		assert.match(headers.authorization, /^Bearer header\./);
		assert.equal(headers.originator, "codex_cli_rs");
		assert.match(headers["User-Agent"], /^codex_cli_rs\//);
		assert.equal(headers["chatgpt-account-id"], "acct-1");
	});
});

test("Codex API omits the account header when auth.json carries no account id", async () => {
	await withCodexDirectory(async (directory) => {
		const authPath = path.join(directory, "auth.json");
		await fs.writeFile(authPath, JSON.stringify({ tokens: { access_token: accessToken(new Date("2026-08-20T00:00:00.000Z")) } }));
		await writeRollout(directory, 20, "2026-08-09T00:00:00.000Z");

		const fetchImpl = stubFetch(200, usageBody({ primary: { used_percent: 42, limit_window_seconds: 604800 } }));
		await readCodexUsage(directory, { now: NOW, authPath, fetchImpl });

		assert.equal((fetchImpl.init?.headers as Record<string, string>)["chatgpt-account-id"], undefined);
	});
});

test("Codex API reports each failure reason once per live attempt, never on a cache hit", async () => {
	await withCodexDirectory(async (directory) => {
		const authPath = await writeAuth(directory, new Date("2026-08-20T00:00:00.000Z"));
		await writeRollout(directory, 20, "2026-08-09T00:00:00.000Z");
		const failures: CodexApiFailure[] = [];
		const onFailure = (failure: CodexApiFailure): void => void failures.push(failure);

		// An unreadable auth.json is reported as missing credentials, and the network is never reached.
		const unusedFetch = stubFetch(200, usageBody({ primary: { used_percent: 42, limit_window_seconds: 604800 } }));
		await readCodexUsage(directory, { now: NOW, authPath: path.join(directory, "absent-auth.json"), fetchImpl: unusedFetch, onFailure });
		assert.deepEqual(failures, [{ kind: "no-credentials" }]);
		assert.equal(unusedFetch.calls, 0);

		resetCodexUsageCache();
		await readCodexUsage(directory, { now: NOW, authPath, fetchImpl: stubFetch(503, { detail: "unavailable" }), onFailure });
		assert.deepEqual(failures.at(-1), { kind: "http-error", status: 503 });

		// The status survives a body-cancel that rejects; the operator must still see the 401.
		resetCodexUsageCache();
		const uncancellable = (async () => ({
			ok: false,
			status: 401,
			body: {
				cancel: async () => {
					throw new Error("stream already errored");
				}
			},
			json: async () => ({})
		})) as unknown as typeof fetch;
		await readCodexUsage(directory, { now: NOW, authPath, fetchImpl: uncancellable, onFailure });
		assert.deepEqual(failures.at(-1), { kind: "http-error", status: 401 });

		resetCodexUsageCache();
		const throwing = (async () => {
			throw new Error("The operation was aborted due to timeout");
		}) as unknown as typeof fetch;
		await readCodexUsage(directory, { now: NOW, authPath, fetchImpl: throwing, onFailure });
		assert.deepEqual(failures.at(-1), { kind: "network-error", message: "The operation was aborted due to timeout" });

		// A cause chain is flattened, so undici's uniform `fetch failed` still names the real reason.
		resetCodexUsageCache();
		const wrapped = (async () => {
			throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED 127.0.0.1:1") });
		}) as unknown as typeof fetch;
		await readCodexUsage(directory, { now: NOW, authPath, fetchImpl: wrapped, onFailure });
		assert.deepEqual(failures.at(-1), { kind: "network-error", message: "fetch failed: connect ECONNREFUSED 127.0.0.1:1" });

		// A 200 whose body will not parse is a payload problem, not an unreachable endpoint.
		resetCodexUsageCache();
		const unparseable = (async () => ({
			ok: true,
			status: 200,
			body: { cancel: async () => undefined },
			json: async () => {
				throw new SyntaxError("Unexpected token '<'");
			}
		})) as unknown as typeof fetch;
		await readCodexUsage(directory, { now: NOW, authPath, fetchImpl: unparseable, onFailure });
		assert.deepEqual(failures.at(-1), { kind: "unreadable-body", message: "Unexpected token '<'" });

		resetCodexUsageCache();
		const nonsense = stubFetch(200, usageBody({ primary: { used_percent: null, limit_window_seconds: 604800 } }));
		await readCodexUsage(directory, { now: NOW, authPath, fetchImpl: nonsense, onFailure });
		assert.deepEqual(failures.at(-1), { kind: "invalid-body" });

		// The memoised failure stands for the backoff window, so the reason is not re-reported per tick.
		const reported = failures.length;
		await readCodexUsage(directory, { now: later(NOW, 30), authPath, fetchImpl: nonsense, onFailure });
		assert.equal(failures.length, reported);
	});
});

test("Codex API keeps its reading when the failure sink throws", async () => {
	await withCodexDirectory(async (directory) => {
		const authPath = await writeAuth(directory, new Date("2026-08-20T00:00:00.000Z"));
		await writeRollout(directory, 20, "2026-08-09T00:00:00.000Z");

		const reading = await readCodexUsage(directory, {
			now: NOW,
			authPath,
			fetchImpl: stubFetch(401, { detail: "unauthorized" }),
			onFailure: () => {
				throw new Error("logger exploded");
			}
		});

		assert.equal(reading.usedPercent, 20);
	});
});

test("default transport issues a real request through the shared dispatcher", async () => {
	// The module-level proxy agent is built on the first call and reads the proxy variables then, so a
	// machine-wide HTTP_PROXY would otherwise swallow a request to a loopback server. Both spellings
	// are set: undici resolves `no_proxy ?? NO_PROXY`, so a lowercase one on the host would win.
	const previous = { upper: process.env.NO_PROXY, lower: process.env.no_proxy };
	process.env.NO_PROXY = "127.0.0.1,localhost";
	process.env.no_proxy = "127.0.0.1,localhost";

	const received: { url?: string; header?: string } = {};
	const server = http.createServer((req, res) => {
		received.url = req.url;
		received.header = req.headers.originator as string | undefined;
		res.writeHead(200, { "content-type": "application/json" });
		res.end(JSON.stringify({ ok: true }));
	});

	try {
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const { port } = server.address() as AddressInfo;

		const response = await defaultFetch()(`http://127.0.0.1:${port}/wham/usage`, {
			method: "GET",
			headers: { originator: "codex_cli_rs" }
		});

		assert.equal(response.status, 200);
		assert.deepEqual(await response.json(), { ok: true });
		assert.equal(received.url, "/wham/usage");
		assert.equal(received.header, "codex_cli_rs");
	} finally {
		await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
		restoreEnv("NO_PROXY", previous.upper);
		restoreEnv("no_proxy", previous.lower);
	}
});

/** Puts one environment variable back, distinguishing "was unset" from "was empty". */
function restoreEnv(name: string, value: string | undefined): void {
	if (value === undefined) {
		delete process.env[name];
	} else {
		process.env[name] = value;
	}
}

test("burn projection ignores rounding noise until usage rises by half a point", () => {
	const history = [{ at: later(NOW, -3600), usedPercent: 30 }];
	const project = (usedPercent: number) => projectExhaustion({ history, usedPercent, observedAt: NOW }, NOW);
	assert.equal(project(30.4), undefined);
	assert.equal(project(30.5)?.percentPerHour, 0.5);
});

test("burn projection ignores samples before the latest reset", () => {
	const reading: UsageReading = {
		usedPercent: 30,
		observedAt: new Date("2026-08-06T12:00:00.000Z"),
		history: [
			{ usedPercent: 70, at: new Date("2026-08-05T12:00:00.000Z") },
			{ usedPercent: 10, at: new Date("2026-08-06T10:00:00.000Z") }
		]
	};

	const samples = currentWindowSamples([...reading.history, { usedPercent: reading.usedPercent, at: reading.observedAt }]);
	assert.deepEqual(samples.map((sample) => sample.usedPercent), [10, 30]);
	const projection = projectExhaustion(reading, new Date("2026-08-06T12:00:00.000Z"));
	assert.equal(projection?.percentPerHour, 10);
});


test("Claude burn estimates ignore history that advanced after the snapshot was read", async () => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "streamdeck-claude-"));
	try {
		const record = (updated_at: string, used_percentage: number) =>
			JSON.stringify({ updated_at, seven_day: { used_percentage } });
		const snapshot = record("2026-12-01T12:00:00Z", 20);
		await fs.writeFile(path.join(directory, "claude.json"), snapshot);
		for (const appendedAt of ["2026-12-01T12:00:01Z", "2026-12-01T12:00:00Z"]) {
			await fs.writeFile(path.join(directory, "claude-history.jsonl"), [
				record("2026-12-01T11:00:00Z", 10), snapshot, record(appendedAt, 50)
			].join("\n"));

			const reading = await readClaudeUsage(directory);
			assert.equal(projectExhaustion(reading, reading.observedAt)?.percentPerHour, 10);
		}

		// A drop before the snapshot within the same second still marks a reset.
		await fs.writeFile(path.join(directory, "claude-history.jsonl"), [
			record("2026-12-01T11:00:00Z", 10), record("2026-12-01T12:00:00Z", 50), snapshot
		].join("\n"));
		const reset = await readClaudeUsage(directory);
		assert.equal(projectExhaustion(reset, reset.observedAt), undefined);
	} finally {
		await fs.rm(directory, { recursive: true, force: true });
	}
});

test("Codex refreshes after a backward clock correction instead of returning a future observation", async () => {
	await withCodexDirectory(async (directory) => {
		const authPath = await writeAuth(directory, later(NOW, 3600));
		const fetchImpl = stubFetch(200, usageBody({ primary: { used_percent: 42, limit_window_seconds: 604800 } }));
		const read = (now: Date) => readCodexUsage(directory, { now, authPath, fetchImpl });
		await read(NOW);
		const corrected = later(NOW, -3600);
		assert.deepEqual((await read(corrected)).observedAt, corrected);
		await read(later(corrected, 15));
		assert.equal(fetchImpl.calls, 2);
	});
});

test("Codex keeps a complete observation at the rollout tail boundary", async () => {
	await withCodexDirectory(async (directory) => {
		const observation = JSON.stringify({
			timestamp: NOW, payload: { rate_limits: { primary: { used_percent: 42, window_minutes: 10080 } } }
		});
		const padding = "x".repeat(512 * 1024 - observation.length - '{"text":""}'.length - 2);
		const tail = [observation, JSON.stringify({ text: padding }), ""].join("\n");
		await fs.writeFile(path.join(directory, "rollout-aligned.jsonl"), "{}\n" + tail);

		const reading = await readCodexUsage(directory, { now: NOW, authPath: path.join(directory, "absent-auth.json") });
		assert.equal(reading.usedPercent, 42);
	});
});

test("Codex callers after a clock rollback share a fresh request once the old request settles", async () => {
	await withCodexDirectory(async (directory) => {
		const authPath = await writeAuth(directory, later(NOW, 3600));
		const held = heldFetch();
		const first = readCodexUsage(directory, { now: NOW, authPath, fetchImpl: held.fetchImpl });
		await held.started;
		const fetchImpl = stubFetch(200, usageBody({ primary: { used_percent: 7, limit_window_seconds: 604800 } }));
		const corrected = later(NOW, -3600);
		const read = () => readCodexUsage(directory, { now: corrected, authPath, fetchImpl });
		const second = read();
		const third = read();
		held.answer(Response.json(usageBody({ primary: { used_percent: 42, limit_window_seconds: 604800 } })));
		assert.equal((await first).usedPercent, 42);
		for (const reading of await Promise.all([second, third])) {
			assert.deepEqual(reading.observedAt, corrected);
			assert.equal(reading.usedPercent, 7);
		}
		assert.equal(fetchImpl.calls, 1);
	});
});
