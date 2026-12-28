import type { PullSource } from "./types";

/** Settings as the Property Inspector saves them. GitHub is on until it is switched off. */
export type PullSettings = { github?: boolean; forgejoUrl?: string };

/** The sources of a key; `invalid` stands for a Forgejo address that cannot be used. */
export function parseSources(settings: PullSettings): (PullSource | "invalid")[] {
	const entered = settings.forgejoUrl?.trim() ?? "";
	return [
		...(settings.github === false ? [] : ["github" as const]),
		...(entered === "" ? [] : [parseForgejoUrl(entered) ?? "invalid" as const])
	];
}

/**
 * Accepts an https address without a user name or password and drops everything after its path.
 *
 * Plain http is refused because the stored sign-in for the host is sent along.
 */
export function parseForgejoUrl(entered: string): `https://${string}` | undefined {
	const url = URL.canParse(entered) ? new URL(entered) : undefined;
	if (url?.protocol !== "https:" || url.username !== "" || url.password !== "") {
		return undefined;
	}
	return `https://${url.host}${url.pathname.replace(/\/+$/, "")}`;
}

/** The page listing the user's pull requests of a source. */
export function listPage(source: PullSource): string {
	return source === "github" ? "https://github.com/pulls" : `${source}/pulls`;
}
