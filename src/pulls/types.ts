/** CI outcome of a pull request's latest commit. `none` also covers a state that could not be read. */
export type CiState = "failed" | "running" | "passed" | "none";

/** One waiting pull request. The URL names the repository, so it must never be logged. */
export type PullRequest = { url: string; ci: CiState };

/**
 * Outcome of reading one source. `problem` marks pull requests that are only part of the answer.
 *
 * `problem` and `reason` are safe to log: they hold no title, repository, address or credential.
 */
export type PullRead = { ok: true; pulls: PullRequest[]; problem?: string } | { ok: false; reason: string };

/** Where pull requests are read from: GitHub, or the base URL of the Forgejo server. */
export type PullSource = "github" | `https://${string}`;

/** Logged apart from every other failure, because only the user can fix it. */
export const NOT_SIGNED_IN = "not signed in";
