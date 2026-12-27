import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import type { DialDownEvent, TouchTapEvent, WillAppearEvent, WillDisappearEvent } from "@elgato/streamdeck";

import { SystemMonitor, accumulateRotationSteps, effectiveRefreshSeconds, isCurrentSystemMetricRevision, normalizeRefreshSeconds } from "../src/actions/system-metrics";
import { SYSTEM_METRIC_KINDS, stepSystemMetric } from "../src/metrics/types";
import { createWindowsMetricsSampler, parseNvidiaMetrics, parsePowerShellMetrics, selectSystemMetric, type SystemMetrics } from "../src/metrics/windows";
import { formatSystemMetric, systemMetricProgress } from "../src/render";

test("Windows metric parsers validate optional fields and calculate GPU memory usage", () => {
	const computer = parsePowerShellMetrics(JSON.stringify({
		cpuUsagePercent: "42.5",
		cpuTemperatureRaw: 3331.5,
		memoryUsagePercent: 68,
		diskUsagePercent: 91,
		networkBytesPerSec: 12_500_000
	}));
	assert.equal(computer.cpuUsagePercent, 42.5);
	assert.equal(Math.round(computer.systemTemperatureC ?? 0), 60);
	assert.equal(computer.networkMbps, 100);

	const gpus = parseNvidiaMetrics("0, 75, 70, 4000, 8000, 120\n1, N/A, N/A, N/A, N/A, N/A");
	assert.equal(gpus.length, 2);
	assert.equal(gpus[0]?.memoryUsagePercent, 50);
	assert.equal(gpus[1]?.usagePercent, undefined);
	assert.equal(selectSystemMetric({ ...computer, gpus }, "memory", 0).value, 68);
	assert.equal(selectSystemMetric({ ...computer, gpus }, "gpu-memory", 0).value, 50);
	assert.equal(selectSystemMetric({ ...computer, gpus }, "gpu-power", 0).value, 120);
});

test("GPU readings follow the selected device and reject impossible memory usage", () => {
	const gpus = parseNvidiaMetrics("0, 75, 70, 9000, 8000, 120\n2, 12, 45, 2000, 8000, 35");
	const metrics = { disks: [], gpus };
	assert.deepEqual(selectSystemMetric(metrics, "gpu", 2), { value: 12, temperatureC: 45, unit: "percent" });
	assert.equal(selectSystemMetric(metrics, "gpu-memory", 2).value, 25);
	assert.equal(selectSystemMetric(metrics, "gpu-power", 2).value, 35);
	assert.equal(selectSystemMetric(metrics, "gpu-memory", 0).value, undefined);
});

test("CPU temperature prefers the LibreHardwareMonitor package sensor over the ACPI thermal zone", () => {
	const withPackage = parsePowerShellMetrics(JSON.stringify({
		cpuUsagePercent: 20,
		cpuPackageTemperatureC: 78.5,
		cpuTemperatureRaw: 3331.5
	}));
	assert.equal(withPackage.cpuPackageTemperatureC, 78.5);
	assert.equal(Math.round(withPackage.systemTemperatureC ?? 0), 60);
	assert.equal(selectSystemMetric({ ...withPackage, gpus: [] }, "cpu", 0).temperatureC, 78.5);

	// LibreHardwareMonitor not running: the chassis zone remains the stand-in.
	const withoutPackage = parsePowerShellMetrics(JSON.stringify({ cpuUsagePercent: 20, cpuTemperatureRaw: 3331.5 }));
	assert.equal(withoutPackage.cpuPackageTemperatureC, undefined);
	assert.equal(Math.round(selectSystemMetric({ ...withoutPackage, gpus: [] }, "cpu", 0).temperatureC ?? 0), 60);

	// An unusable package reading must not shadow the fallback.
	for (const bogus of [null, "n/a", Number.NaN, 4_000, -300]) {
		const rejected = parsePowerShellMetrics(JSON.stringify({ cpuPackageTemperatureC: bogus, cpuTemperatureRaw: 3331.5 }));
		assert.equal(rejected.cpuPackageTemperatureC, undefined);
		assert.equal(Math.round(selectSystemMetric({ ...rejected, gpus: [] }, "cpu", 0).temperatureC ?? 0), 60);
	}
});

test("system metric formatting and progress handle network units and unavailable values", () => {
	assert.equal(formatSystemMetric("network", 12.34), "12.3 Mbps");
	assert.equal(formatSystemMetric("network", undefined), "--");
	assert.equal(formatSystemMetric("network", Number.NaN), "--");
	assert.equal(formatSystemMetric("network", 100_001), "--");

	assert.equal(systemMetricProgress("network", 500), 50);
	assert.equal(systemMetricProgress("network", 1_000), 100);
	assert.equal(systemMetricProgress("network", undefined), undefined);
	assert.equal(systemMetricProgress("network", Number.POSITIVE_INFINITY), undefined);
});

test("Windows metrics sampler shares concurrent reads and respects interval cache", async () => {
	let calls = 0;
	const metrics: SystemMetrics = { gpus: [], disks: [], sampledAt: new Date() };
	const sampler = createWindowsMetricsSampler(async () => {
		calls += 1;
		await Promise.resolve();
		return metrics;
	}, 60_000);

	const [first, second] = await Promise.all([sampler.read(), sampler.read()]);
	assert.equal(first, second);
	assert.equal(calls, 1);
	await sampler.read();
	assert.equal(calls, 1);
	await sampler.read(true);
	assert.equal(calls, 2);

	// A configured refresh faster than the constructor interval must not keep serving the cached sample.
	await new Promise((resolve) => setTimeout(resolve, 5));
	await sampler.read(false, 1);
	assert.equal(calls, 3);
	await sampler.read();
	assert.equal(calls, 3);
});

test("the configured refresh interval accepts select strings and clamps out-of-range values", () => {
	assert.equal(normalizeRefreshSeconds(30), 30);
	assert.equal(normalizeRefreshSeconds("60"), 60);
	assert.equal(normalizeRefreshSeconds(" 10 "), 10);
	assert.equal(normalizeRefreshSeconds(1), 10);
	assert.equal(normalizeRefreshSeconds(9_999), 120);

	for (const bogus of [undefined, null, "", "fast", Number.NaN, Number.POSITIVE_INFINITY, {}]) {
		assert.equal(normalizeRefreshSeconds(bogus), 15);
	}
});

test("the shared ticker runs at the fastest configured interval and defaults only when unconfigured", () => {
	// The default answers the empty set; folding it in as a seed would cap every result at 15s.
	assert.equal(effectiveRefreshSeconds([]), 15);
	assert.equal(effectiveRefreshSeconds([{ refreshSeconds: "120" }]), 120);
	assert.equal(effectiveRefreshSeconds([{ refreshSeconds: "10" }]), 10);
	assert.equal(effectiveRefreshSeconds([{ refreshSeconds: 120 }]), 120);

	// The fastest visible key wins, whichever order the map yields.
	assert.equal(effectiveRefreshSeconds([{ refreshSeconds: "60" }, { refreshSeconds: "10" }]), 10);
	assert.equal(effectiveRefreshSeconds([{ refreshSeconds: "10" }, { refreshSeconds: "60" }]), 10);

	// A key that never chose an interval, or stored an unusable one, contributes the default.
	assert.equal(effectiveRefreshSeconds([{ metric: "cpu" }]), 15);
	assert.equal(effectiveRefreshSeconds([{ refreshSeconds: "fast" }]), 15);
	assert.equal(effectiveRefreshSeconds([{ refreshSeconds: 9_999 }, { metric: "cpu" }]), 15);
	assert.equal(effectiveRefreshSeconds([{ refreshSeconds: "120" }, { metric: "cpu" }]), 15);
});

test("per-drive disk rows are validated and a single drive survives the JSON array collapse", () => {
	const many = parsePowerShellMetrics(JSON.stringify({
		diskUsagePercent: 60,
		disks: [
			{ id: "C:", usagePercent: 91 },
			{ id: "D:", usagePercent: "42.5" },
			{ id: "E:", usagePercent: 140 },
			{ id: "", usagePercent: 10 },
			{ id: 3, usagePercent: 10 },
			"not-a-row"
		]
	}));
	assert.deepEqual(many.disks, [
		{ id: "C:", usagePercent: 91 },
		{ id: "D:", usagePercent: 42.5 },
		// An out-of-range percentage is dropped while the drive itself stays selectable.
		{ id: "E:", usagePercent: undefined }
	]);

	// ConvertTo-Json -Compress emits a bare object when exactly one fixed drive exists.
	const one = parsePowerShellMetrics(JSON.stringify({ disks: { id: "C:", usagePercent: 12 } }));
	assert.deepEqual(one.disks, [{ id: "C:", usagePercent: 12 }]);
	assert.deepEqual(parsePowerShellMetrics("not json").disks, []);
	assert.deepEqual(parsePowerShellMetrics(JSON.stringify({ disks: 7 })).disks, []);
});

test("the disk metric can be scoped to one drive and reports nothing when it is gone", () => {
	const metrics: SystemMetrics = {
		gpus: [],
		diskUsagePercent: 60,
		disks: [{ id: "C:", usagePercent: 91 }, { id: "D:" }]
	};

	// No scope keeps the aggregate over every fixed drive.
	assert.equal(selectSystemMetric(metrics, "disk", 0).value, 60);
	assert.equal(selectSystemMetric(metrics, "disk", 0, "   ").value, 60);

	// Stream Deck settings may carry a trailing separator or different casing than Win32_LogicalDisk.
	assert.equal(selectSystemMetric(metrics, "disk", 0, "C:").value, 91);
	assert.equal(selectSystemMetric(metrics, "disk", 0, "c:\\").value, 91);

	// A drive that is present but unreadable, and one that is gone, both leave the value unavailable.
	assert.equal(selectSystemMetric(metrics, "disk", 0, "D:").value, undefined);
	assert.equal(selectSystemMetric(metrics, "disk", 0, "Z:").value, undefined);
});

test("system monitor ignores an older asynchronous render after settings change", () => {
	assert.equal(isCurrentSystemMetricRevision(2, 1), false);
	assert.equal(isCurrentSystemMetricRevision(2, 2), true);
	assert.equal(isCurrentSystemMetricRevision(undefined, 1), false);
});

test("the Property Inspector offers exactly the rotation order", async () => {
	// The dial steps through SYSTEM_METRIC_KINDS while the inspector renders its own <option> list.
	// Nothing but this test stops an edit to one from silently disagreeing with the other.
	const inspector = await fs.readFile(
		path.join(import.meta.dirname, "..", "com.kadragon.aiusage.sdPlugin", "ui", "system-monitor.html"),
		"utf8"
	);
	const select = /<sdpi-select setting="metric"[\s\S]*?<\/sdpi-select>/.exec(inspector)?.[0];
	assert.ok(select, "the metric selector is missing from the Property Inspector");

	const options = [...select.matchAll(/<option value="([^"]+)"/g)].map((match) => match[1]);
	assert.deepEqual(options, [...SYSTEM_METRIC_KINDS]);
});

test("metric rotation wraps in both directions and recovers from an unknown metric", () => {
	// A full turn in either direction must land back where it started.
	for (const metric of SYSTEM_METRIC_KINDS) {
		assert.equal(stepSystemMetric(metric, SYSTEM_METRIC_KINDS.length), metric);
		assert.equal(stepSystemMetric(stepSystemMetric(metric, 1), -1), metric);
	}

	assert.equal(stepSystemMetric("cpu", 1), SYSTEM_METRIC_KINDS[1]);
	assert.equal(stepSystemMetric(SYSTEM_METRIC_KINDS[0], -1), SYSTEM_METRIC_KINDS[SYSTEM_METRIC_KINDS.length - 1]);
	assert.equal(stepSystemMetric("not-a-metric", 0), SYSTEM_METRIC_KINDS[0]);
	assert.equal(stepSystemMetric(undefined, 1), SYSTEM_METRIC_KINDS[1]);
});

test("dial rotation steps on accumulated ticks and restarts the count on reversal", () => {
	// One detent is half a step, so a single tick only carries; the second tick commits the change.
	assert.deepEqual(accumulateRotationSteps(0, 1), { steps: 0, remainder: 1 });
	assert.deepEqual(accumulateRotationSteps(1, 1), { steps: 1, remainder: 0 });
	assert.deepEqual(accumulateRotationSteps(0, 5), { steps: 2, remainder: 1 });
	assert.deepEqual(accumulateRotationSteps(0, -2), { steps: -1, remainder: 0 });

	// Turning back discards the carried tick instead of spending the reversal on cancelling it.
	assert.deepEqual(accumulateRotationSteps(1, -1), { steps: 0, remainder: -1 });
	assert.deepEqual(accumulateRotationSteps(3, 0), { steps: 0, remainder: 3 });
	assert.deepEqual(accumulateRotationSteps(3, Number.NaN), { steps: 0, remainder: 3 });
});

for (const dial of [false, true]) {
	test(`System Monitor drops obsolete ${dial ? "dial" : "key"} writes while preparing the display`, async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		t.mock.method(Object.getPrototypeOf(createWindowsMetricsSampler()), "read", async () => ({ gpus: [], disks: [] }));
		const action = new SystemMonitor();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let writes = 0;
		const prepare = async () => {
			started.resolve();
			await release.promise;
		};
		const write = async () => { writes++; };
		const target = {
			id: "monitor", isKey: () => !dial, isDial: () => dial,
			setTitle: prepare, setImage: write, setFeedbackLayout: prepare, setFeedback: write
		};
		Object.defineProperty(action, "actions", { value: [] });
		const pending = action.onWillAppear({
			action: target, payload: { settings: {} }
		} as unknown as WillAppearEvent);
		await started.promise;
		action.onWillDisappear({ action: target } as unknown as WillDisappearEvent);
		release.resolve();
		await pending;
		assert.equal(writes, 0);
	});
}

test("a clock rollback invalidates a settled Windows sample but still shares the next read", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 7_200_000 });
	let calls = 0;
	const sampler = createWindowsMetricsSampler(async () => ({ gpus: [], disks: [], cpuUsagePercent: ++calls }));
	await sampler.read();
	t.mock.timers.setTime(3_600_000);
	const [first, second] = await Promise.all([sampler.read(), sampler.read()]);
	assert.equal(first.cpuUsagePercent, 2);
	assert.equal(first, second);
});

test("a forced wake sample follows a pending read and shares the retry", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 0 });
	const pending = Promise.withResolvers<SystemMetrics>();
	let calls = 0;
	const sampler = createWindowsMetricsSampler(async () => {
		if (++calls === 1) {
			return pending.promise;
		}
		return { gpus: [], disks: [], cpuUsagePercent: 91 };
	});
	const tick = sampler.read();
	t.mock.timers.tick(3_600_000);
	const wake = sampler.read("wake");
	const dial = sampler.read(true);
	assert.equal(calls, 1);
	pending.resolve({ gpus: [], disks: [], cpuUsagePercent: 3 });
	await tick;
	assert.equal((await wake).cpuUsagePercent, 91);
	assert.equal(await dial, await wake);
	assert.equal(await sampler.read(), await wake);
	assert.equal(calls, 2);
});

test("a pre-sleep refresh cannot paint its reading during the wake refresh", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const pending = Promise.withResolvers<SystemMetrics>();
	const wake = Promise.withResolvers<SystemMetrics>();
	t.mock.method(Object.getPrototypeOf(createWindowsMetricsSampler()), "read",
		(force: boolean | "wake") => force === "wake" ? wake.promise : pending.promise);
	const action = new SystemMonitor();
	const faces: string[] = [];
	const key = {
		id: "cpu", isKey: () => true, setTitle: async () => {},
		setImage: async (image: string) => { faces.push(decodeURIComponent(image)); }
	};
	Object.defineProperty(action, "actions", { value: [key] });
	const before = action.onWillAppear({ action: key, payload: { settings: {} } } as unknown as WillAppearEvent);
	const after = action.refreshAll({ force: "wake" });
	pending.resolve({ gpus: [], disks: [], cpuUsagePercent: 3 });
	await before;
	wake.resolve({ gpus: [], disks: [], cpuUsagePercent: 91 });
	await after;
	assert.equal(faces.length, 1);
	assert.match(faces[0], />91%</);
});

test("wake while hidden invalidates the Windows cache without sampling until a key returns", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 0 });
	let calls = 0;
	const sampler = createWindowsMetricsSampler(async () => ({ gpus: [], disks: [], cpuUsagePercent: ++calls }));
	t.mock.method(Object.getPrototypeOf(sampler), "read", sampler.read.bind(sampler));
	const action = new SystemMonitor();
	const faces: string[] = [];
	const key = {
		id: "cpu", isKey: () => true, setTitle: async () => {},
		setImage: async (image: string) => { faces.push(decodeURIComponent(image)); }
	};
	const visible = [key];
	Object.defineProperty(action, "actions", { value: visible });
	const show = () => action.onWillAppear({
		action: key, payload: { settings: { refreshSeconds: "120" } }
	} as unknown as WillAppearEvent);
	await show();
	visible.pop();
	action.onWillDisappear({ action: key } as unknown as WillDisappearEvent);
	t.mock.timers.tick(60_000);
	await action.refreshAll({ force: "wake" });
	assert.equal(calls, 1);
	visible.push(key);
	await show();
	assert.equal(calls, 2);
	assert.match(faces.at(-1)!, />2%</);
});

test("dial presses during sampling keep other visible monitor keys updating", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	const pending = Promise.withResolvers<SystemMetrics>();
	const next = Promise.withResolvers<SystemMetrics>();
	let reads = 0;
	const sampler = createWindowsMetricsSampler(() => ++reads === 1 ? pending.promise : next.promise);
	t.mock.method(Object.getPrototypeOf(sampler), "read", sampler.read.bind(sampler));
	const monitor = new SystemMonitor();
	const faces: string[] = [];
	const key = {
		id: "cpu", isKey: () => true, setTitle: async () => {},
		setImage: async (image: string) => { faces.push(decodeURIComponent(image)); }
	};
	const dial = {
		id: "dial", isKey: () => false, isDial: () => true,
		setFeedbackLayout: async () => {}, setFeedback: async () => {}
	};
	Object.defineProperty(monitor, "actions", { value: [key, dial] });
	const appear = (action: typeof dial | typeof key) => monitor.onWillAppear({
		action, payload: { settings: {} }
	} as unknown as WillAppearEvent);
	const initial = Promise.all([appear(key), appear(dial)]);
	monitor.onDialDown({ action: dial } as unknown as DialDownEvent);
	monitor.onTouchTap({ action: dial } as unknown as TouchTapEvent);
	pending.resolve({ gpus: [], disks: [], cpuUsagePercent: 55 });
	await initial;
	assert.ok(faces.length > 0);
	assert.equal(reads, 1);
});

test("after wake every monitor follows the fastest visible interval until that key leaves", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval"] });
	t.mock.method(Object.getPrototypeOf(createWindowsMetricsSampler()), "read", async () => ({ gpus: [], disks: [] }));
	const monitor = new SystemMonitor();
	const slow = { id: "slow", isKey: () => true, setTitle: async () => {}, setImage: t.mock.fn(async () => {}) };
	const fast = { ...slow, id: "fast", setImage: async () => {} };
	const visible = [slow, fast];
	Object.defineProperty(monitor, "actions", { value: visible });
	for (const key of visible) {
		await monitor.onWillAppear({
			action: key, payload: { settings: { refreshSeconds: key === fast ? "10" : "120" } }
		} as unknown as WillAppearEvent);
	}
	await monitor.refreshAll({ force: "wake" });
	slow.setImage.mock.resetCalls();
	t.mock.timers.tick(10_000);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(slow.setImage.mock.callCount(), 1);
	visible.pop();
	monitor.onWillDisappear({ action: fast } as unknown as WillDisappearEvent);
	t.mock.timers.tick(119_000);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(slow.setImage.mock.callCount(), 1);
	t.mock.timers.tick(1_000);
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(slow.setImage.mock.callCount(), 2);
});
