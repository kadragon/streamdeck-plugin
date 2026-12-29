import type { BreakTimerView } from "./break-timer/state";
import type { CalendarFace } from "./calendar/face";
import type { HcAgentStatusReading, HcDisplayMode } from "./hc/status";
import { isPlausibleReading, normalizeDiskDrive, SYSTEM_METRIC_UNITS, type SystemMetricKind, type SystemMetricUnit } from "./metrics/types";
import type { PullFace } from "./pulls/face";
import type { ServiceRow } from "./services/status";
import type { UsageSource } from "./usage/types";

/** Stream Deck renders key images on a square canvas; 144px matches the @2x key size. */
const SIZE = 144;

/** Widest a line of text may be before it is scaled down to fit the key. */
const TEXT_MAX_WIDTH = 126;

/**
 * Rough advance width of one character, as a fraction of the key font size.
 *
 * Only used to decide when to shrink text, so an approximation is enough — it errs on the wide side.
 */
const CHAR_WIDTH_RATIO = 0.56;

/** Uppercase System Monitor headers include 1.2px of tracking and wide letters such as W. */
const SYSTEM_HEADER_WIDTH_RATIO = 0.7;

/** Colour used for the number past the alert threshold, and for a caption warning of early exhaustion. */
const DANGER_COLOR = "#FF5A5F";

/** Colour used for everything that marks a reading as no longer current. */
const STALE_COLOR = "#E0A33E";

/** Dimming of a stale reading, shared by the usage and System Monitor keys so both age the same way. */
const STALE_OPACITY = 0.6;

const SYSTEM_AMBER_COLOR = "#FFB84D";
const SYSTEM_GOOD_COLOR = "#48D597";
const SYSTEM_UNAVAILABLE_COLOR = "#6B7076";
const SYSTEM_GOOD_BACKGROUND = "#14503D";
const SYSTEM_AMBER_BACKGROUND = "#5A3D14";
const SYSTEM_DANGER_BACKGROUND = "#5A1F2C";
const SYSTEM_UNAVAILABLE_BACKGROUND = "#202D3B";
const SYSTEM_MAX_PERCENT = 100;

/**
 * Value that fills the gauge completely, per metric.
 *
 * Percent-native metrics are full at 100. Network and GPU power have no intrinsic ceiling, so these
 * are display conventions rather than machine properties — one table so a rescale is one edit.
 */
const SYSTEM_METRIC_FULL_SCALE: Record<SystemMetricKind, number> = {
	cpu: SYSTEM_MAX_PERCENT,
	gpu: SYSTEM_MAX_PERCENT,
	memory: SYSTEM_MAX_PERCENT,
	disk: SYSTEM_MAX_PERCENT,
	network: 1_000,
	"gpu-memory": SYSTEM_MAX_PERCENT,
	"gpu-power": 500
};

const SYSTEM_NEUTRAL_BACKGROUND = "#172235";
const SYSTEM_NEUTRAL_COLOR = "#5E8CFF";

/**
 * Fixed vertical rhythm of the System Monitor key face: header, value, gauge, footer.
 *
 * The rows are constants rather than inline numbers because the four bands must stay clear of each
 * other at every text size the auto-fit can produce.
 */
const SYSTEM_HEADER_BASELINE = 44;
const SYSTEM_VALUE_BASELINE = 92;
const SYSTEM_GAUGE_X = 22;
const SYSTEM_GAUGE_Y = 104;
const SYSTEM_GAUGE_WIDTH = 100;
const SYSTEM_GAUGE_HEIGHT = 9;
/** A reading of exactly zero still draws this much fill, so it cannot be mistaken for no reading. */
const SYSTEM_GAUGE_MIN_FILL = 3;
const SYSTEM_FOOTER_BASELINE = 131;

/** Font used by key faces whose text is part of the rendered SVG rather than Stream Deck's title layer. */
const KEY_FONT_FAMILY = "Segoe UI, Helvetica, Arial, sans-serif";

/** Attributes for text whose digits change in place: equal-width digits keep it from shifting between updates. */
const TABULAR_DIGITS = `style="font-variant-numeric:tabular-nums" font-feature-settings="'tnum'"`;

/**
 * Per-source branding for the key face; the accent colour is what tells the two keys apart at a glance.
 *
 * With no border on the face, the backdrop tint is the only thing carrying the brand besides the text,
 * so it is a touch stronger than a plain dark grey would be.
 */
const BRANDS: Record<UsageSource, { label: string; accent: string; backdrop: string }> = {
	claude: { label: "CLAUDE", accent: "#D97757", backdrop: "#24160F" },
	codex: { label: "CODEX", accent: "#10A37F", backdrop: "#0D2019" }
};

/**
 * Everything the key face needs to draw one reading.
 */
export type KeyFace = {
	source: UsageSource;
	/** Percentage of the weekly allowance consumed, or `undefined` when no reading is available. */
	usedPercent?: number;
	/** Small caption under the percentage, e.g. a reset countdown or how old the reading is. */
	caption?: string;
	/** Marks the reading as no longer current: dims the number and switches the caption to amber. */
	stale?: boolean;
	/** Past the alert threshold; turns the number red. */
	danger?: boolean;
	/** The caption is a warning rather than a plain countdown; turns it red. */
	warn?: boolean;
};

export type SystemMonitorFace = {
	metric: SystemMetricKind;
	value?: number;
	unit?: SystemMetricUnit;
	temperatureC?: number;
	status?: "ready" | "missing" | "stale" | "unsupported";
	/** Which NVIDIA GPU the reading came from; shown in the header only when it is not the default. */
	gpuIndex?: number;
	/** Which fixed drive the disk reading is scoped to; blank means every fixed drive. */
	diskDrive?: string;
};

/** Frames one key face: a square canvas filled with the background, encoded as the data URI the SDK takes. */
function keyImage(background: string, content: string): string {
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
<rect width="${SIZE}" height="${SIZE}" fill="${background}"/>
${content}
</svg>`;

	return `data:image/svg+xml;charset=utf8,${encodeURIComponent(svg)}`;
}

/**
 * Builds the key image as an inline SVG data URI.
 */
export function renderKey(face: KeyFace): string {
	const { usedPercent } = face;
	const hasReading = usedPercent !== undefined;
	const clamped = Math.min(100, Math.max(0, usedPercent ?? 0));
	const brand = BRANDS[face.source];

	// The brand accent stays on the label even in the danger state, so the key remains identifiable as
	// Claude or Codex while the number itself does the warning.
	const numberColor = !hasReading ? "#6b7076" : face.danger ? DANGER_COLOR : brand.accent;
	const captionColor = face.stale ? STALE_COLOR : face.warn ? DANGER_COLOR : "#9aa0a8";

	return keyImage(brand.backdrop, `<g font-family="${KEY_FONT_FAMILY}" text-anchor="middle">
<text x="72" y="34" fill="${brand.accent}" font-size="19" font-weight="700" letter-spacing="2" opacity="${face.stale ? STALE_OPACITY : 1}">${escapeText(brand.label)}</text>
${face.stale ? `<circle cx="129" cy="24" r="4.5" fill="${STALE_COLOR}"/>` : ""}
${renderValue(hasReading, clamped, numberColor, face.stale === true)}
${renderCaption(face.caption ?? "", captionColor)}
</g>`);
}

/** Builds a deterministic, local-only key face for the Windows System Monitor action. */
export function renderSystemMonitor(face: SystemMonitorFace): string {
	const usageColor = isSystemValue(face.metric, face.value) ? "#F2F4F7" : SYSTEM_UNAVAILABLE_COLOR;
	const temperature = temperaturePalette(face);
	const headerLabel = systemHeaderLabel(face.metric, face.gpuIndex, face.diskDrive);

	return keyImage(temperature.background, `<rect x="8" y="8" width="128" height="128" rx="14" fill="#0B1220" opacity="0.52" stroke="${temperature.accent}" stroke-width="2"/>
<g font-family="${KEY_FONT_FAMILY}">
<text x="72" y="${SYSTEM_HEADER_BASELINE}" fill="#F2F4F7" font-size="${fitFontSize(headerLabel.length, 21, 13, SYSTEM_HEADER_WIDTH_RATIO)}" font-weight="700" text-anchor="middle" letter-spacing="1.2">${escapeText(headerLabel)}</text>
${renderSystemValue(face.metric, face.value, face.unit, usageColor, face.status)}
${renderSystemGauge(face.metric, face.value, systemMonitorAccent(face), face.status)}
${renderSystemStatus(face.status)}
${renderSystemTemperature(face, temperature.accent)}
</g>`);
}

/** Renders the selected HC count, reserving dashes for an unavailable reading. */
export function renderHcAgentKey(mode: HcDisplayMode, reading: HcAgentStatusReading | undefined): string {
	const isWaiting = mode === "waiting";
	const count = reading?.[mode].length;
	const value = String(count ?? "--");
	const accent = isWaiting ? SYSTEM_AMBER_COLOR : SYSTEM_GOOD_COLOR;
	const valueColor = count ? accent : "#F2F4F7";

	return keyImage("#0B1220", `<rect x="8" y="8" width="128" height="128" rx="14" fill="${SYSTEM_NEUTRAL_BACKGROUND}" stroke="#29415D" stroke-width="2"/>
<g font-family="${KEY_FONT_FAMILY}" text-anchor="middle" font-weight="700">
<text x="72" y="89" fill="${valueColor}" font-size="${fitFontSize(value.length, 72, 14)}">${value}</text>
<text x="72" y="117" fill="${accent}" font-size="16">${isWaiting ? "WAITING" : "RUNNING"}</text>
</g>`);
}

/**
 * Per-phase wording and colour of the break timer key.
 *
 * The break face is a steady colour change, never a blink or alert: the key reminds, it does not
 * interrupt.
 */
const BREAK_TIMER_PHASES: Record<BreakTimerView["phase"], { header: string; footer: string; accent: string; background: string }> = {
	idle: { header: "READY", footer: "Press to start", accent: "#7E9DBA", background: "#0B1220" },
	running: { header: "FOCUS", footer: "Press to pause", accent: SYSTEM_NEUTRAL_COLOR, background: SYSTEM_NEUTRAL_BACKGROUND },
	paused: { header: "PAUSED", footer: "Press to resume", accent: SYSTEM_AMBER_COLOR, background: "#2A2414" },
	break: { header: "BREAK", footer: "Press for next", accent: SYSTEM_GOOD_COLOR, background: SYSTEM_GOOD_BACKGROUND }
};

/** Builds the break timer key face; `intervalMs` is what an idle key would count down from. */
export function renderBreakTimerKey(view: BreakTimerView, intervalMs: number): string {
	const phase = BREAK_TIMER_PHASES[view.phase];
	const value = view.phase === "break" ? "Take a break" : formatBreakTimer(view.phase === "idle" ? intervalMs : view.remainingMs);
	const valueSize = view.phase === "break" ? fitFontSize(value.length, 22, 16) : fitFontSize(value.length, 44, 28);
	const valueColor = view.phase === "idle" || view.phase === "paused" ? "#9AA0A8" : "#F2F4F7";

	return keyImage(phase.background, `<rect x="8" y="8" width="128" height="128" rx="14" fill="#0B1220" opacity="0.52" stroke="${phase.accent}" stroke-width="2"/>
<g font-family="${KEY_FONT_FAMILY}" text-anchor="middle">
<text x="72" y="${SYSTEM_HEADER_BASELINE}" fill="${phase.accent}" font-size="21" font-weight="700" letter-spacing="1.2">${escapeText(phase.header)}</text>
<text x="72" y="${SYSTEM_VALUE_BASELINE}" fill="${valueColor}" font-size="${valueSize}" font-weight="700" ${TABULAR_DIGITS}>${escapeText(value)}</text>
<text x="72" y="${SYSTEM_FOOTER_BASELINE - 6}" fill="#9AA0A8" font-size="${fitFontSize(phase.footer.length, 14, 11)}" font-weight="600">${escapeText(phase.footer)}</text>
</g>`);
}

/** Per-state colour of a service row; the words `DOWN` and `...` keep the states apart without colour. */
const SERVICE_COLORS: Record<ServiceRow["state"], { accent: string; background: string }> = {
	up: { accent: SYSTEM_GOOD_COLOR, background: SYSTEM_GOOD_BACKGROUND },
	slow: { accent: SYSTEM_AMBER_COLOR, background: SYSTEM_AMBER_BACKGROUND },
	down: { accent: "#FFFFFF", background: "#B3262E" },
	pending: { accent: "#9AA0A8", background: SYSTEM_UNAVAILABLE_BACKGROUND },
	invalid: { accent: "#9AA0A8", background: SYSTEM_UNAVAILABLE_BACKGROUND }
};

const SERVICE_ROW_GAP = 4;
const SERVICE_ROW_PADDING = 8;
const SERVICE_LABEL_GAP = 6;

/** Smallest label text that stays legible on the 96px keys of a Stream Deck Neo. */
const SERVICE_LABEL_MIN_SIZE = 17;

/**
 * Builds the service status key: one coloured band per service, or a set-up hint without any.
 *
 * One or two services stack the label over the response time; three put them side by side,
 * because the shorter bands have no height for two lines of legible text.
 */
export function renderServiceStatus(rows: ServiceRow[]): string {
	if (rows.length === 0) {
		return renderNotice("SERVICES", "SET UP");
	}

	const height = (SIZE - SERVICE_ROW_GAP * (rows.length + 1)) / rows.length;
	const bands = rows.map((row, index) => renderServiceRow(row, SERVICE_ROW_GAP + index * (height + SERVICE_ROW_GAP), height, rows.length === 3));
	return keyImage("#0B1220", `<g font-family="${KEY_FONT_FAMILY}" font-weight="700">
${bands.join("\n")}
</g>`);
}

/** A key without data to draw: what it is about over the one thing to say. */
function renderNotice(subject: string, message: string, color = "#F2F4F7"): string {
	return keyImage("#0B1220", `<g font-family="${KEY_FONT_FAMILY}" text-anchor="middle" font-weight="700">
<text x="72" y="66" fill="#9AA0A8" font-size="21">${subject}</text>
<text x="72" y="98" fill="${color}" font-size="${fitFontSize(1, 30, 20, textWidthRatio([...message]))}">${message}</text>
</g>`);
}

const CALENDAR_COLORS: Record<Extract<CalendarFace, { title: string }>["state"], { accent: string; background: string }> = {
	upcoming: { accent: "#8FB0FF", background: SYSTEM_NEUTRAL_BACKGROUND },
	soon: { accent: SYSTEM_AMBER_COLOR, background: "#6B430C" },
	running: { accent: SYSTEM_GOOD_COLOR, background: SYSTEM_GOOD_BACKGROUND }
};

/** Title sizes to try in order; the smaller one still leaves 14px letters on a 96px Stream Deck Neo key. */
const CALENDAR_TITLE_FITS = [{ size: 27, lines: 2 }, { size: 21, lines: 3 }];
const CALENDAR_TITLE_MIDDLE = 73;

/** Builds the next event key: start time, title and remaining time, or a notice without an event. */
export function renderCalendar(face: CalendarFace): string {
	switch (face.state) {
		case "setup": return renderNotice("CALENDAR", "SET UP");
		case "invalid": return renderNotice("CALENDAR", "URL?");
		case "loading": return renderNotice("CALENDAR", "...");
		case "failed": return renderNotice("CALENDAR", "ERROR", DANGER_COLOR);
		case "none": return renderNotice("TODAY", "NO EVENTS");
	}

	const { accent, background } = CALENDAR_COLORS[face.state];
	const opacity = face.old ? STALE_OPACITY : 1;
	const fits = CALENDAR_TITLE_FITS.map(({ size, lines }) => ({ size, ...wrapText(face.title, size, lines) }));
	const { size, lines } = fits.find((fit) => !fit.cut && !fit.split) ?? fits.find((fit) => !fit.cut) ?? fits[fits.length - 1]!;
	const lineHeight = size * 1.2;
	const firstBaseline = CALENDAR_TITLE_MIDDLE + size * 0.36 - ((lines.length - 1) * lineHeight) / 2;
	const title = lines.map((line, index) => `<text x="72" y="${round(firstBaseline + index * lineHeight)}" fill="#F2F4F7" font-size="${size}">${escapeText(line)}</text>`);

	// The badge takes the right of the top line, so the time moves to the left; the dot never appears with it.
	const time = face.overlaps ? `x="9" y="30" text-anchor="start"` : `x="72" y="30"`;

	return keyImage(background, `<g font-family="${KEY_FONT_FAMILY}" text-anchor="middle" font-weight="700">
<text ${time} fill="${accent}" font-size="27" opacity="${opacity}" ${TABULAR_DIGITS}>${face.time}</text>
${face.overlaps ? `<rect x="88" y="6" width="50" height="30" rx="6" fill="#B3262E"/>
<text x="113" y="28.5" fill="#FFFFFF" font-size="21">겹침</text>` : ""}
${face.old ? `<circle cx="129" cy="21" r="6" fill="${STALE_COLOR}"/>` : ""}
${title.join("\n")}
<text x="72" y="134" fill="${accent}" font-size="${fitFontSize(1, 25, 18, textWidthRatio([...face.detail]))}" opacity="${opacity}" ${TABULAR_DIGITS}>${face.detail}</text>
</g>`);
}

/** Builds the pull requests key: how many are open and, below, how many of them have failed or running CI. */
export function renderPullRequests(face: PullFace): string {
	switch (face.state) {
		case "setup": return renderNotice("PULLS", "SET UP");
		case "invalid": return renderNotice("PULLS", "URL?");
		case "loading": return renderNotice("PULLS", "...");
		case "failed": return renderNotice("PULLS", "ERROR", DANGER_COLOR);
	}

	const { open, failed, running, old } = face;
	const { accent, background } = failed > 0 ? SERVICE_COLORS.down
		: running > 0 ? SERVICE_COLORS.slow
		: { accent: "#8FB0FF", background: SYSTEM_NEUTRAL_BACKGROUND };
	const lines = [...(failed > 0 ? [`${failed} failed`] : []), ...(running > 0 ? [`${running} running`] : [])];
	const size = lines.length === 2 ? 52 : 72;
	const details = lines.map((line, index) => `<text x="72" y="${132 - (lines.length - 1 - index) * 27}" fill="${accent}" font-size="25">${line}</text>`);

	return keyImage(background, `<g font-family="${KEY_FONT_FAMILY}" text-anchor="middle" font-weight="700" opacity="${old ? STALE_OPACITY : 1}">
<text x="72" y="28" fill="${accent}" font-size="21">PULLS</text>
<text x="72" y="${lines.length === 2 ? 77 : lines.length === 1 ? 97 : 107}" fill="#F2F4F7" font-size="${fitFontSize(1, size, 30, textWidthRatio([...`${open}`]))}" ${TABULAR_DIGITS}>${open}</text>
${details.join("\n")}
</g>
${old ? `<circle cx="129" cy="21" r="6" fill="${STALE_COLOR}"/>` : ""}`);
}

/** Breaks text into lines, at spaces unless a word had to be `split`, and ends with an ellipsis when `cut`. */
function wrapText(text: string, size: number, maxLines: number): { lines: string[]; cut: boolean; split: boolean } {
	const lines: string[] = [];
	let split = false;
	let rest = [...text];
	while (rest.length > 0 && lines.length < maxLines) {
		let count = rest.length;
		while (count > 1 && textWidthRatio(rest.slice(0, count)) * size > TEXT_MAX_WIDTH) {
			count -= 1;
		}
		if (count < rest.length && lines.length < maxLines - 1) {
			const space = rest.lastIndexOf(" ", count);
			split ||= space <= 0;
			count = space > 0 ? space : count;
		}
		lines.push(rest.slice(0, count).join(""));
		rest = [...rest.slice(count).join("").trimStart()];
	}
	const cut = rest.length > 0;
	return { lines: cut ? lines.with(-1, `${[...lines[lines.length - 1]!].slice(0, -1).join("").trimEnd()}…`) : lines, cut, split };
}

function renderServiceRow(row: ServiceRow, y: number, height: number, sideBySide: boolean): string {
	const { accent, background } = SERVICE_COLORS[row.state];
	const value = serviceValue(row);
	const left = SERVICE_ROW_GAP + SERVICE_ROW_PADDING;
	const right = SIZE - left;
	const middle = y + height / 2;
	// Side by side, the word DOWN is set smaller than a number to leave the label room.
	const valueSize = sideBySide ? (row.responseMs === undefined ? 20 : 24) : height > SIZE / 2 ? 40 : 32;
	const valueWidth = sideBySide ? textWidthRatio([...value]) * valueSize + SERVICE_LABEL_GAP : 0;
	const label = fitServiceLabel(row.label, sideBySide ? 21 : valueSize * 0.7, right - left - valueWidth);
	const labelY = sideBySide ? middle + 8 : middle - valueSize * 0.25;
	const valueY = sideBySide ? middle + 8 : middle + valueSize * 0.75;
	const unit = row.responseMs === undefined || sideBySide ? "" : `<tspan font-size="18"> ms</tspan>`;

	return `<rect x="${SERVICE_ROW_GAP}" y="${round(y)}" width="${SIZE - 2 * SERVICE_ROW_GAP}" height="${round(height)}" rx="8" fill="${background}"/>
<text x="${left}" y="${round(labelY)}" fill="#F2F4F7" font-size="${label.size}">${escapeText(label.text)}</text>
<text x="${right}" y="${round(valueY)}" fill="${accent}" font-size="${valueSize}" text-anchor="end" opacity="${row.retrying ? STALE_OPACITY : 1}" ${TABULAR_DIGITS}>${value}${unit}</text>`;
}

function serviceValue(row: ServiceRow): string {
	switch (row.state) {
		case "down": return "DOWN";
		case "invalid": return "URL?";
		case "pending": return "...";
		default: return `${row.responseMs}`;
	}
}

/** Shrinks a label to the given width, then cuts what still does not fit at the smallest legible size. */
function fitServiceLabel(label: string, preferred: number, maxWidth: number): { text: string; size: number } {
	const characters = [...label];
	while (characters.length > 1 && textWidthRatio(characters) * SERVICE_LABEL_MIN_SIZE > maxWidth) {
		characters.pop();
	}
	return { text: characters.join(""), size: fitFontSize(1, preferred, SERVICE_LABEL_MIN_SIZE, textWidthRatio(characters), maxWidth) };
}

/** Rough width of bold text at font size 1. Labels are user text, so narrow, capital and Hangul letters differ too much for one average. */
function textWidthRatio(characters: string[]): number {
	return characters.reduce((sum, character) => {
		if (character >= "\u1100" || /[MWmw]/.test(character)) {
			return sum + 0.95;
		}
		return sum + (/[A-HJ-Z]/.test(character) ? 0.68 : /[Ifijlrt.:/ ]/.test(character) ? 0.38 : CHAR_WIDTH_RATIO);
	}, 0);
}

/** Formats a remaining duration as `m:ss`, rounding up so a fresh cycle reads as the full interval. */
export function formatBreakTimer(remainingMs: number): string {
	const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/**
 * Draws the percentage, or a question mark when there is nothing to show.
 *
 * A dashed placeholder reads as a number at key size, so the no-data case gets a glyph that cannot be
 * mistaken for a value.
 */
function renderValue(hasReading: boolean, percent: number, color: string, stale: boolean): string {
	const opacity = stale ? STALE_OPACITY : 1;

	if (!hasReading) {
		return `<text x="72" y="97" fill="${color}" font-size="62" font-weight="700" opacity="${opacity}">?</text>`;
	}

	const digits = `${Math.round(percent)}`;
	// The "%" sign rides along at 45% of the number's size, so both shrink together on a 3-digit value.
	const size = fitFontSize(digits.length + 0.45, 66, 44);

	return `<text x="72" y="97" fill="${color}" font-size="${size}" font-weight="700" opacity="${opacity}" ${TABULAR_DIGITS}>${escapeText(digits)}<tspan font-size="${round(size * 0.45)}" dy="-3">%</tspan></text>`;
}

/**
 * Draws the caption, shrinking it when the text would otherwise run past the edge of the key.
 */
function renderCaption(caption: string, color: string): string {
	if (caption === "") {
		return "";
	}

	const size = fitFontSize(caption.length, 21, 15);

	return `<text x="72" y="128" fill="${color}" font-size="${size}" font-weight="600" ${TABULAR_DIGITS}>${escapeText(caption)}</text>`;
}

/**
 * Scales a font size down until the given number of characters fits within the available width.
 */
function fitFontSize(charCount: number, preferred: number, minimum: number, widthRatio = CHAR_WIDTH_RATIO, maxWidth = TEXT_MAX_WIDTH): number {
	const width = charCount * widthRatio * preferred;
	if (width <= maxWidth) {
		return preferred;
	}

	return round(Math.max(minimum, (preferred * maxWidth) / width));
}

/**
 * Formats a reset time as a compact countdown, e.g. `3d 4h` or `52m`.
 */
export function formatCountdown(resetsAt: Date, now: Date): string {
	const minutes = Math.max(0, Math.round((resetsAt.getTime() - now.getTime()) / 60_000));
	if (minutes < 60) {
		return `${minutes}m`;
	}

	const hours = Math.floor(minutes / 60);
	if (hours < 24) {
		return `${hours}h ${minutes % 60}m`;
	}

	return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function round(value: number): number {
	return Math.round(value * 10) / 10;
}

export function formatSystemMetric(metric: SystemMetricKind, value: number | undefined, unit?: SystemMonitorFace["unit"]): string {
	if (!isSystemValue(metric, value)) {
		return "--";
	}

	if (unit === "mbps" || SYSTEM_METRIC_UNITS[metric] === "mbps") {
		return `${formatDecimal(value)} Mbps`;
	}
	if (unit === "watts" || SYSTEM_METRIC_UNITS[metric] === "watts") {
		return `${formatDecimal(value)} W`;
	}

	return `${Math.round(value)}%`;
}

/**
 * Accent colour for one System Monitor reading.
 *
 * Shared by the key gauge and the Stream Deck+ dial bar so the two faces cannot drift apart.
 */
export function systemMonitorAccent(face: SystemMonitorFace): string {
	// A stale reading keeps its magnitude but loses the ready accent, so an old value can never be read
	// as a current one on either face.
	return face.status === "stale" ? STALE_COLOR : temperaturePalette(face).accent;
}

/** Temperature caption for the dial's header row, or `""` when the metric reports none. */
export function formatSystemTemperature(face: SystemMonitorFace): string {
	const temperature = shownTemperature(face);
	return temperature === undefined ? "" : `${Math.round(temperature)}°C`;
}

/** Status caption shared by both faces, or `""` when the reading needs no annotation. */
export function systemStatusLabel(status: SystemMonitorFace["status"]): string {
	return status === undefined || status === "ready" ? "" : status === "unsupported" ? "UNSUPPORTED" : status === "stale" ? "STALE" : "NO DATA";
}

export function systemMetricProgress(metric: SystemMetricKind, value: number | undefined): number | undefined {
	if (!isSystemValue(metric, value)) {
		return undefined;
	}

	return Math.max(0, Math.min(100, (value / SYSTEM_METRIC_FULL_SCALE[metric]) * 100));
}

function isSystemValue(metric: SystemMetricKind, value: number | undefined): value is number {
	return isPlausibleReading(SYSTEM_METRIC_UNITS[metric], value);
}

function renderSystemValue(metric: SystemMetricKind, value: number | undefined, unit: SystemMonitorFace["unit"], color: string, status: SystemMonitorFace["status"]): string {
	const formatted = formatSystemMetric(metric, value, unit);
	const size = fitFontSize(formatted.length, 44, 18);
	return `<text x="72" y="${SYSTEM_VALUE_BASELINE}" fill="${color}" font-size="${size}" font-weight="700" text-anchor="middle" opacity="${status === "stale" ? STALE_OPACITY : 1}" ${TABULAR_DIGITS}>${escapeText(formatted)}</text>`;
}

/**
 * Draws the magnitude gauge: a track that is always present, and a fill only when there is a reading.
 *
 * A genuine zero still gets a minimum-width nub so it stays distinguishable from a missing reading,
 * which draws no fill at all.
 */
function renderSystemGauge(metric: SystemMetricKind, value: number | undefined, accent: string, status: SystemMonitorFace["status"]): string {
	const track = `<rect x="${SYSTEM_GAUGE_X}" y="${SYSTEM_GAUGE_Y}" width="${SYSTEM_GAUGE_WIDTH}" height="${SYSTEM_GAUGE_HEIGHT}" rx="${SYSTEM_GAUGE_HEIGHT / 2}" fill="#0B1220" stroke="#2A3A55" stroke-width="1"/>`;
	const progress = systemMetricProgress(metric, value);
	if (progress === undefined) {
		return track;
	}

	const width = Math.max(SYSTEM_GAUGE_MIN_FILL, round((progress / 100) * SYSTEM_GAUGE_WIDTH));
	return `${track}
<rect x="${SYSTEM_GAUGE_X}" y="${SYSTEM_GAUGE_Y}" width="${width}" height="${SYSTEM_GAUGE_HEIGHT}" rx="${SYSTEM_GAUGE_HEIGHT / 2}" fill="${accent}" opacity="${status === "stale" ? STALE_OPACITY : 1}"/>`;
}

/** Draws the measured temperature as a chip, on the metrics that carry one. */
function renderSystemTemperature(face: SystemMonitorFace, color: string): string {
	const temperature = shownTemperature(face);
	if (temperature === undefined) {
		return "";
	}

	return `<text x="130" y="${SYSTEM_FOOTER_BASELINE}" fill="${color}" font-size="14" font-weight="700" text-anchor="end" ${TABULAR_DIGITS}>${Math.round(temperature)}&#176;</text>`;
}

/** The metrics whose reading is accompanied by a temperature sensor. */
function hasTemperatureChannel(metric: SystemMetricKind): boolean {
	return metric === "cpu" || metric === "gpu";
}

/**
 * The temperature a face may show, or `undefined` when the metric has no sensor or the reading is unusable.
 *
 * The key chip, the dial caption, and the backdrop all ask here, so none can show a temperature another hides.
 */
function shownTemperature({ metric, temperatureC, status }: SystemMonitorFace): number | undefined {
	return hasTemperatureChannel(metric) && status !== "unsupported" && isPlausibleReading("celsius", temperatureC) ? temperatureC : undefined;
}

function temperaturePalette(face: SystemMonitorFace): { background: string; accent: string } {
	if (!hasTemperatureChannel(face.metric)) {
		return { background: SYSTEM_NEUTRAL_BACKGROUND, accent: face.status === "unsupported" ? SYSTEM_UNAVAILABLE_COLOR : SYSTEM_NEUTRAL_COLOR };
	}

	const value = shownTemperature(face);
	if (value === undefined) {
		return { background: SYSTEM_UNAVAILABLE_BACKGROUND, accent: SYSTEM_UNAVAILABLE_COLOR };
	}

	if (value >= 80) {
		return { background: SYSTEM_DANGER_BACKGROUND, accent: DANGER_COLOR };
	}

	if (value >= 60) {
		return { background: SYSTEM_AMBER_BACKGROUND, accent: SYSTEM_AMBER_COLOR };
	}

	return { background: SYSTEM_GOOD_BACKGROUND, accent: SYSTEM_GOOD_COLOR };
}

function renderSystemStatus(status: SystemMonitorFace["status"]): string {
	if (status === undefined || status === "ready") {
		return "";
	}

	const label = systemStatusLabel(status);
	const color = status === "stale" ? STALE_COLOR : SYSTEM_UNAVAILABLE_COLOR;
	return `<text x="14" y="${SYSTEM_FOOTER_BASELINE}" fill="${color}" font-size="11" font-weight="600" text-anchor="start" letter-spacing="1">${label}</text>`;
}

/** Header text: the metric name, plus the GPU index or disk drive when the key is scoped to one. */
export function systemHeaderLabel(metric: SystemMetricKind, gpuIndex: number | undefined, diskDrive?: string): string {
	const label = systemMetricLabel(metric);
	if (metric === "disk") {
		const drive = normalizeDiskDrive(diskDrive);
		return drive === undefined ? label : `${label} ${drive}`;
	}
	if (!isGpuScoped(metric) || typeof gpuIndex !== "number" || !Number.isInteger(gpuIndex) || gpuIndex <= 0) {
		return label;
	}

	return `${label} #${gpuIndex}`;
}

function isGpuScoped(metric: SystemMetricKind): boolean {
	return metric === "gpu" || metric === "gpu-memory" || metric === "gpu-power";
}

function systemMetricLabel(metric: SystemMetricKind): string {
	const labels: Record<SystemMetricKind, string> = {
		cpu: "CPU",
		gpu: "GPU",
		memory: "RAM",
		disk: "DISK",
		network: "NETWORK",
		"gpu-memory": "GPU MEM",
		"gpu-power": "GPU POWER"
	};
	return labels[metric];
}

function formatDecimal(value: number): string {
	const rounded = Math.round(value * 10) / 10;
	return Number.isInteger(rounded) ? `${rounded}` : rounded.toFixed(1);
}

/**
 * Escapes the characters that would otherwise break out of an SVG text node.
 */
function escapeText(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
