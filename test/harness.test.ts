import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const SKIPPED = new Set([".git", ".worktrees", "node_modules"]);

test("harness check passes on the repository and fails when a required file is missing", async () => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "streamdeck-harness-"));
	const validate = () => spawnSync("bash", ["scripts/validate-harness.sh"], { cwd: directory, encoding: "utf8" });
	try {
		await fs.cp(REPO_ROOT, directory, {
			recursive: true,
			verbatimSymlinks: true,
			filter: (source) => !SKIPPED.has(path.relative(REPO_ROOT, source))
		});

		const intact = validate();
		assert.equal(intact.status, 0, intact.stdout);
		assert.match(intact.stdout, /LEVEL 2/);

		await fs.rm(path.join(directory, "docs", "runbook.md"));
		const broken = validate();
		assert.equal(broken.status, 1, broken.stdout);
		assert.match(broken.stdout, /FAIL {2}docs\/runbook\.md missing/);
	} finally {
		await fs.rm(directory, { recursive: true, force: true });
	}
});
