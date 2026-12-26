import assert from "node:assert/strict";
import test from "node:test";

import { parseNvidiaMetrics, parsePowerShellMetrics } from "../src/metrics/windows";
import { formatBreakTimer, formatSystemMetric, formatSystemTemperature, renderBreakTimerKey, renderKey, renderSystemMonitor, systemHeaderLabel, systemMetricProgress, systemMonitorAccent, systemStatusLabel } from "../src/render";

function decodeImage(image: string): string {
	return decodeURIComponent(image.slice(image.indexOf(",") + 1));
}

test("renderers keep no-data and unsupported states visibly distinct", () => {
	assert.match(decodeImage(renderKey({ source: "claude" })), />\?</);
	assert.match(decodeImage(renderSystemMonitor({ metric: "cpu", status: "unsupported" })), /UNSUPPORTED/);
	assert.match(decodeImage(renderSystemMonitor({ metric: "cpu" })), /--/);
});

test("gauge progress clamps to the metric's full scale and rejects unusable readings", () => {
	assert.equal(systemMetricProgress("cpu", 42), 42);
	assert.equal(systemMetricProgress("cpu", 0), 0);
	assert.equal(systemMetricProgress("network", 500), 50);
	assert.equal(systemMetricProgress("network", 2_000), 100);
	assert.equal(systemMetricProgress("gpu-power", 125), 25);
	assert.equal(systemMetricProgress("gpu-power", 900), 100);

	// A reading that is absent, non-finite, or outside the metric's plausible range must not resolve to
	// a number, so a missing value can never be drawn as a real low reading.
	assert.equal(systemMetricProgress("cpu", undefined), undefined);
	assert.equal(systemMetricProgress("cpu", Number.NaN), undefined);
	assert.equal(systemMetricProgress("cpu", 140), undefined);
	assert.equal(systemMetricProgress("network", -1), undefined);
});

test("key face draws a gauge fill for a reading and none for a missing one", () => {
	const fills = (image: string): string[] => decodeImage(image).match(/<rect x="22"[^>]*fill="#(?!0B1220)[^"]*"/g) ?? [];

	assert.equal(fills(renderSystemMonitor({ metric: "cpu", value: 50, temperatureC: 40 })).length, 1);
	// A genuine zero stays visibly a reading; a missing one draws the track alone.
	assert.equal(fills(renderSystemMonitor({ metric: "cpu", value: 0, temperatureC: 40 })).length, 1);
	assert.equal(fills(renderSystemMonitor({ metric: "cpu", status: "missing" })).length, 0);
});

test("temperature is shown as a value on the metrics that measure one", () => {
	assert.match(decodeImage(renderSystemMonitor({ metric: "cpu", value: 20, temperatureC: 72 })), /72&#176;/);
	assert.match(decodeImage(renderSystemMonitor({ metric: "gpu", value: 20, temperatureC: 55 })), /55&#176;/);

	// Out of range, unsupported, and metrics with no sensor must not invent a chip.
	assert.doesNotMatch(decodeImage(renderSystemMonitor({ metric: "cpu", value: 20, temperatureC: 900 })), /&#176;/);
	assert.doesNotMatch(decodeImage(renderSystemMonitor({ metric: "cpu", temperatureC: 40, status: "unsupported" })), /&#176;/);
	assert.doesNotMatch(decodeImage(renderSystemMonitor({ metric: "memory", value: 20, temperatureC: 40 })), /&#176;/);
});

test("System Monitor fits long GPU headers and throughput on the key", () => {
	const sizes = (image: string) => [...decodeImage(image).matchAll(/<text [^>]*font-size="([\d.]+)"[^>]*>([^<]+)<\/text>/g)]
		.map(([, size, text]) => [text, Number(size)] as const);

	// Segoe UI Bold at the old sizes measured 153px and 162px on a 144px key.
	const gpu = new Map(sizes(renderSystemMonitor({ metric: "gpu-power", gpuIndex: 1, value: 125.4 })));
	const network = new Map(sizes(renderSystemMonitor({ metric: "network", value: 12345.6 })));
	assert.ok(gpu.get("GPU POWER #1")! <= 17);
	assert.ok(network.get("12345.6 Mbps")! <= 20);
	assert.deepEqual(sizes(renderSystemMonitor({ metric: "cpu", value: 50 })), [["CPU", 21], ["50%", 44]]);
});

test("header names the GPU index only when it is not the default GPU", () => {
	assert.match(decodeImage(renderSystemMonitor({ metric: "gpu", value: 20, gpuIndex: 1 })), />GPU #1</);
	assert.match(decodeImage(renderSystemMonitor({ metric: "gpu", value: 20, gpuIndex: 0 })), />GPU</);
	assert.doesNotMatch(decodeImage(renderSystemMonitor({ metric: "gpu", value: 20, gpuIndex: 0 })), />GPU #/);
	assert.doesNotMatch(decodeImage(renderSystemMonitor({ metric: "cpu", value: 20, gpuIndex: 2 })), />CPU #/);
});

test("header names the disk drive only when the key is scoped to one", () => {
	assert.equal(systemHeaderLabel("disk", 0, "C:"), "DISK C:");
	assert.equal(systemHeaderLabel("disk", 0, "c:\\"), "DISK C:");
	assert.equal(systemHeaderLabel("disk", 0), "DISK");
	assert.equal(systemHeaderLabel("disk", 0, "   "), "DISK");

	// The drive scope belongs to the disk metric alone and never leaks into another header.
	assert.equal(systemHeaderLabel("memory", 0, "C:"), "RAM");
	assert.match(decodeImage(renderSystemMonitor({ metric: "disk", value: 20, diskDrive: "D:" })), />DISK D:</);
});

test("dial and key faces share one status, temperature, and accent source", () => {
	assert.equal(systemStatusLabel("ready"), "");
	assert.equal(systemStatusLabel(undefined), "");
	assert.equal(systemStatusLabel("stale"), "STALE");
	assert.equal(systemStatusLabel("missing"), "NO DATA");
	assert.equal(systemStatusLabel("unsupported"), "UNSUPPORTED");

	assert.equal(formatSystemTemperature({ metric: "cpu", temperatureC: 71.4 }), "71°C");
	assert.equal(formatSystemTemperature({ metric: "memory", temperatureC: 71 }), "");
	assert.equal(formatSystemTemperature({ metric: "cpu", temperatureC: 900 }), "");
	assert.equal(formatSystemTemperature({ metric: "cpu", temperatureC: 71, status: "unsupported" }), "");

	// The accent the dial bar uses must be the same colour the key gauge draws.
	const hot = systemMonitorAccent({ metric: "cpu", value: 90, temperatureC: 85 });
	const cool = systemMonitorAccent({ metric: "cpu", value: 90, temperatureC: 40 });
	assert.notEqual(hot, cool);
	assert.match(decodeImage(renderSystemMonitor({ metric: "cpu", value: 90, temperatureC: 85 })), new RegExp(hot));
});

test("a stale reading is visibly aged on both the gauge and the value", () => {
	const fresh = decodeImage(renderSystemMonitor({ metric: "cpu", value: 90, temperatureC: 40 }));
	const stale = decodeImage(renderSystemMonitor({ metric: "cpu", value: 90, temperatureC: 40, status: "stale" }));
	assert.notEqual(fresh, stale);

	// The gauge keeps its magnitude but loses the ready accent and is dimmed, so an old value cannot
	// be read as a current one on either face.
	assert.match(stale, /opacity="0\.6"/);
	assert.equal(systemMonitorAccent({ metric: "cpu", value: 90, temperatureC: 40, status: "stale" }), "#E0A33E");
	assert.notEqual(
		systemMonitorAccent({ metric: "cpu", value: 90, temperatureC: 40, status: "stale" }),
		systemMonitorAccent({ metric: "cpu", value: 90, temperatureC: 40 })
	);
	assert.match(stale, /STALE/);
});

test("break timer face labels every phase in English and never animates", () => {
	const idle = decodeImage(renderBreakTimerKey({ phase: "idle" }, 25 * 60_000));
	assert.match(idle, />READY</);
	assert.match(idle, />25:00</);

	const running = decodeImage(renderBreakTimerKey({ phase: "running", remainingMs: 61_500 }, 25 * 60_000));
	assert.match(running, />FOCUS</);
	assert.match(running, />1:02</);

	const paused = decodeImage(renderBreakTimerKey({ phase: "paused", remainingMs: 15 * 60_000 }, 25 * 60_000));
	assert.match(paused, />PAUSED</);
	assert.match(paused, />15:00</);

	const rest = decodeImage(renderBreakTimerKey({ phase: "break" }, 25 * 60_000));
	assert.match(rest, />BREAK</);
	assert.match(rest, />Take a break</);

	// A calm face: no SVG animation on any phase.
	for (const face of [idle, running, paused, rest]) {
		assert.doesNotMatch(face, /<animate|<set /);
	}
});

test("break timer countdown rounds up so a fresh cycle shows the full interval", () => {
	assert.equal(formatBreakTimer(25 * 60_000), "25:00");
	assert.equal(formatBreakTimer(59_001), "1:00");
	assert.equal(formatBreakTimer(1), "0:01");
	assert.equal(formatBreakTimer(180 * 60_000), "180:00");
	assert.equal(formatBreakTimer(-5), "0:00");
});

test("the reader and the key face accept the same range for every reading", () => {
	const base = (field: string, value: number) => parsePowerShellMetrics(JSON.stringify({ [field]: value }));
	const gpu = (column: number, value: number) => parseNvidiaMetrics(["0", 1, 1, 1, 1, 1].with(column, value).join(","))[0];
	const cases: [string, number, number, number, (value: number) => number | undefined, (value: number) => boolean][] = [
		["percent", 0, 100, 0.1, (value) => base("cpuUsagePercent", value).cpuUsagePercent, (value) => formatSystemMetric("cpu", value) !== "--"],
		["mbps", 0, 100_000, 1, (value) => base("networkBytesPerSec", value * 125_000).networkMbps, (value) => formatSystemMetric("network", value) !== "--"],
		["watts", 0, 2_000, 0.1, (value) => gpu(5, value).powerW, (value) => formatSystemMetric("gpu-power", value) !== "--"],
		["celsius", -50, 150, 0.1, (value) => gpu(2, value).temperatureC, (value) => formatSystemTemperature({ metric: "gpu", temperatureC: value }) !== ""]
	];
	for (const [unit, minimum, maximum, step, read, shows] of cases) {
		for (const value of [minimum, maximum]) {
			assert.equal(read(value), value, `${unit} reader accepts ${value}`);
			assert.equal(shows(value), true, `${unit} face shows ${value}`);
		}
		for (const value of [minimum - step, maximum + step]) {
			assert.equal(read(value), undefined, `${unit} reader rejects ${value}`);
			assert.equal(shows(value), false, `${unit} face hides ${value}`);
		}
	}
});
