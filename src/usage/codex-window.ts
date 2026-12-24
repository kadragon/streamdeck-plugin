/** Seconds in the weekly rate-limit window. */
const WEEKLY_WINDOW_SECONDS = 604800;

/** Shortest window that can plausibly be the weekly one; anything below is a burst limit. */
const MIN_WINDOW_SECONDS = 86400;

/**
 * Picks the window that best matches the weekly allowance.
 *
 * Codex reports a primary and a secondary window without naming which allowance each covers, so the one
 * whose length is closest to a week wins. The rollout files and the usage endpoint spell the fields
 * differently, so the caller says how long a window is and gets its own payload shape back.
 */
export function pickWeeklyWindow<T extends object>(windows: unknown[], lengthSeconds: (window: T) => number): T | undefined {
	const distance = (window: T): number => Math.abs(lengthSeconds(window) - WEEKLY_WINDOW_SECONDS);

	return windows
		.filter((window): window is T => window !== null && typeof window === "object" && lengthSeconds(window as T) >= MIN_WINDOW_SECONDS)
		.sort((a, b) => distance(a) - distance(b))[0];
}
