import { runCommand, type CommandResult } from "./command";
import { NOT_SIGNED_IN, type CiState, type PullRead, type PullRequest } from "./types";

/** `gh` exits with this code when no account is signed in. */
const GH_NOT_SIGNED_IN = 4;

const WAITING = "is:pr is:open draft:false archived:false sort:created-desc";

/** One request for all three searches. A review request to one of the user's teams counts as theirs. */
const QUERY = `query {
	authored: search(type: ISSUE, first: 100, query: "${WAITING} author:@me") { ...waiting }
	review: search(type: ISSUE, first: 100, query: "${WAITING} review-requested:@me") { ...waiting }
	owned: search(type: ISSUE, first: 100, query: "${WAITING} user:@me") { ...waiting }
}
fragment waiting on SearchResultItemConnection {
	issueCount
	nodes { ... on PullRequest { url statusCheckRollup { state } } }
}`;

const CI_STATES: Record<string, CiState> = {
	ERROR: "failed",
	FAILURE: "failed",
	PENDING: "running",
	EXPECTED: "running",
	SUCCESS: "passed"
};

/** Reads the waiting pull requests through the installed `gh`, which keeps the GitHub token to itself. */
export async function readGitHub(run = runCommand): Promise<PullRead> {
	const result = await run("gh", ["api", "graphql", "--hostname", "github.com", "-f", `query=${QUERY}`], {
		env: { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1" },
		programFile: "GitHub CLI/gh.exe"
	});
	const pulls = parseGitHub(result.stdout);
	if (pulls !== undefined) {
		// `gh` also fails when GitHub answered only a part of the query.
		return result.failure === undefined ? pulls : { ...pulls, problem: "GitHub answered only in part" };
	}
	return { ok: false, reason: describeFailure(result) };
}

/** Reads the answer, or gives `undefined` when it holds no search result at all. */
function parseGitHub(output: string): Extract<PullRead, { ok: true }> | undefined {
	const data = parseJson(output)?.data;
	const searches = [data?.authored, data?.review, data?.owned];
	if (!searches.some((search) => Array.isArray(search?.nodes))) {
		return undefined;
	}

	const pulls = new Map<string, PullRequest>();
	let complete = true;
	for (const search of searches) {
		const nodes: any[] = Array.isArray(search?.nodes) ? search.nodes : [];
		complete &&= search?.issueCount === nodes.length;
		for (const node of nodes) {
			const state = node?.statusCheckRollup?.state;
			const ci = state === undefined ? "none" : CI_STATES[state];
			if (typeof node?.url !== "string" || !node.url.startsWith("https://github.com/")) {
				complete = false;
				continue;
			}
			complete &&= ci !== undefined;
			pulls.set(node.url, { url: node.url, ci: ci ?? "none" });
		}
	}
	return { ok: true, pulls: [...pulls.values()], problem: complete ? undefined : "some pull requests could not be read" };
}

function parseJson(output: string): any {
	try {
		return JSON.parse(output);
	} catch {
		return undefined;
	}
}

/** Names the failure without quoting `gh`, whose messages can name repositories. */
function describeFailure({ failure, stderr }: CommandResult): string {
	if (failure === "missing") {
		return "the gh command was not found";
	}
	if (failure === undefined) {
		return "the answer could not be read";
	}
	if (typeof failure === "string") {
		return `gh ${failure}`;
	}
	const status = /\(HTTP (\d{3})\)/.exec(stderr)?.[1];
	if (failure.exit === GH_NOT_SIGNED_IN || status === "401") {
		return NOT_SIGNED_IN;
	}
	return status === undefined ? `gh exited with code ${failure.exit}` : `HTTP ${status}`;
}
