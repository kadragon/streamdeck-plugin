import { execFile } from "node:child_process";
import { join } from "node:path";

/** Why a command gave no answer; `exit` is its exit code. */
export type CommandFailure = "missing" | "timed out" | "failed" | { exit: number };

/**
 * Outcome of one command. A caller must not log `stdout` or `stderr`: they can hold a credential or
 * repository names, which is why a failure is returned rather than thrown as Node's error object.
 */
export type CommandResult = { stdout: string; stderr: string; failure?: CommandFailure };

export type RunCommand = (command: string, args: string[], options?: CommandOptions) => Promise<CommandResult>;

type CommandOptions = {
	/** Sent on standard input, which is closed either way so that the command cannot wait for an answer. */
	input?: string;
	env?: Record<string, string>;
	/** Path under Program Files to try next, since Stream Deck can inherit an older PATH than a shell. */
	programFile?: string;
	timeoutMs?: number;
};

const COMMAND_TIMEOUT_MS = 20_000;

/** Runs a command without a console window, bounded by a timeout. */
export const runCommand: RunCommand = async (command, args, options = {}) => {
	const result = await run(command, args, options);
	const { ProgramFiles: programFiles } = process.env;
	return result.failure === "missing" && process.platform === "win32" && programFiles && options.programFile
		? run(join(programFiles, options.programFile), args, options)
		: result;
};

function run(command: string, args: string[], { input = "", env, timeoutMs = COMMAND_TIMEOUT_MS }: CommandOptions): Promise<CommandResult> {
	return new Promise((resolve) => {
		const child = execFile(command, args, { timeout: timeoutMs, windowsHide: true, env: { ...process.env, ...env } }, (error, stdout, stderr) => {
			resolve({ stdout, stderr, failure: error === null ? undefined : describeFailure(error) });
		});
		// A command that exits without reading its input is reported through its exit code.
		child.stdin?.on("error", () => undefined);
		child.stdin?.end(input);
	});
}

function describeFailure({ code, killed }: { code?: unknown; killed?: boolean }): CommandFailure {
	if (code === "ENOENT") {
		return "missing";
	}
	if (typeof code === "number") {
		return { exit: code };
	}
	return killed && code == null ? "timed out" : "failed";
}
