export type SystemMetricKind = "cpu" | "gpu" | "memory" | "disk" | "network" | "gpu-memory" | "gpu-power";

export const SYSTEM_METRIC_KINDS: readonly SystemMetricKind[] = [
	"cpu",
	"gpu",
	"memory",
	"disk",
	"network",
	"gpu-memory",
	"gpu-power"
];

export function isSystemMetricKind(value: unknown): value is SystemMetricKind {
	return typeof value === "string" && (SYSTEM_METRIC_KINDS as readonly string[]).includes(value);
}

/** Plausible range of a reading per unit; anything outside it is a sensor fault, not a value. */
const READING_RANGES = {
	percent: [0, 100],
	mbps: [0, 100_000],
	watts: [0, 2_000],
	celsius: [-50, 150]
} as const;

export type ReadingUnit = keyof typeof READING_RANGES;

/** Unit a metric's value is measured in; Celsius only ever accompanies a value. */
export type SystemMetricUnit = Exclude<ReadingUnit, "celsius">;

/**
 * The unit of each metric, stated once for the reader that labels a value and the renderer that judges it.
 *
 * A complete table rather than a default, so a new metric cannot silently count as a percentage.
 */
export const SYSTEM_METRIC_UNITS: Record<SystemMetricKind, SystemMetricUnit> = {
	cpu: "percent",
	gpu: "percent",
	memory: "percent",
	disk: "percent",
	network: "mbps",
	"gpu-memory": "percent",
	"gpu-power": "watts"
};

/**
 * Tells whether a reading is finite and plausible for its unit.
 *
 * The parser that accepts a reading and the renderer that prints it must agree: with two copies of the
 * range, a value the reader starts to accept would still render as missing.
 */
export function isPlausibleReading(unit: ReadingUnit, value: number | undefined): value is number {
	const [minimum, maximum] = READING_RANGES[unit];
	return typeof value === "number" && Number.isFinite(value) && value >= minimum && value <= maximum;
}

/**
 * Canonical form of a drive identifier, ignoring case and the trailing separator Windows tools add.
 *
 * It lives here, in the module with no Node dependencies, because both the sampler that picks which
 * drive to read and the renderer that prints the drive name must agree: two copies that drift would
 * let a key show one drive's name over another drive's percentage.
 */
export function normalizeDiskDrive(value: unknown): string | undefined {
	if (typeof value !== "string") {
		return undefined;
	}

	const trimmed = value.trim().replace(/[\\/]+$/, "").toUpperCase();
	return trimmed === "" ? undefined : trimmed;
}

/**
 * Steps through {@link SYSTEM_METRIC_KINDS}, which is the order the Property Inspector offers.
 *
 * The list wraps in both directions so a dial never stops at an end, and an unrecognized current
 * metric falls back to the first entry rather than leaving the dial stuck.
 */
export function stepSystemMetric(current: unknown, steps: number): SystemMetricKind {
	const length = SYSTEM_METRIC_KINDS.length;
	const index = isSystemMetricKind(current) ? SYSTEM_METRIC_KINDS.indexOf(current) : 0;
	const offset = Number.isFinite(steps) ? Math.trunc(steps) : 0;
	return SYSTEM_METRIC_KINDS[(((index + offset) % length) + length) % length] as SystemMetricKind;
}
