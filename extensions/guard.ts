/**
 * Thin Pi tool-call guard shim delegating to the shared Python engine (`guard.py pi`).
 *
 * Keeps one canonical implementation for `~/.agents/guard-policy.json` across Antigravity and Pi,
 * failing closed if `guard.py` is unavailable, times out, returns malformed JSON, or sees an
 * unsupported shell tool or protected `subagent` working directory.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { unrefTimer, validatePathNormalization } from "./shared.ts";

const FILE_TOOLS = new Set(["read", "write", "edit", "grep", "find", "ls", "transcribe_file"]);
const PATH_KEYS = ["path", "file_path", "filePath", "file", "dir", "directory", "target", "cwd"] as const;
const GUARDED_TOOLS = new Set([...FILE_TOOLS, "bash", "powershell", "subagent"]);
const GUARD_TIMEOUT_MS = 5_000;
const MAX_STDOUT_BYTES = 64 * 1024;
const MAX_STDERR_BYTES = 4 * 1024;

export interface GuardResponse {
	decision: "allow" | "deny" | "confirm";
	reason?: string;
	label?: string;
	preview?: string;
}

function resolveGuardScript(): string {
	return process.env.FMIND_GUARD_PY || path.join(os.homedir(), ".gemini", "antigravity-cli", "guard.py");
}

function resolvePython(): string {
	return fs.existsSync("/usr/bin/python3") ? "/usr/bin/python3" : "python3";
}

function validateToolPathArgs(toolName: string, input: Record<string, unknown>): string | undefined {
	const keys = toolName === "bash" ? (["cwd"] as const) : PATH_KEYS;
	for (const key of keys) {
		const val = input[key];
		if (typeof val !== "string") continue;
		const err = validatePathNormalization(val, `${toolName} ${key}`, {
			allowLeadingAt: toolName !== "bash",
			rejectTilde: toolName === "bash",
		});
		if (err) return err;
	}
	return undefined;
}

function extractSubagentCwds(input: Record<string, unknown>): {
	cwds: string[];
	usesDefaultCwd: boolean;
	error?: string;
} {
	const seen = new Set<string>();
	const collect = (value: unknown, field: string): string | undefined => {
		if (value === undefined) return undefined;
		if (typeof value !== "string") return `Blocked subagent: invalid non-string ${field}`;
		const err = validatePathNormalization(value, `subagent ${field}`, {
			rejectEmpty: true,
			rejectTilde: true,
		});
		if (err) return err;
		seen.add(value);
		return undefined;
	};

	const rootErr = collect(input.cwd, "cwd");
	if (rootErr) return { cwds: [], usesDefaultCwd: false, error: rootErr };

	let hasMultiItems = false;
	let usesDefaultCwd = false;
	for (const listKey of ["tasks", "chain"] as const) {
		const list = input[listKey];
		if (list === undefined) continue;
		if (!Array.isArray(list)) {
			return { cwds: [], usesDefaultCwd: false, error: `Blocked subagent: invalid non-array ${listKey}` };
		}
		if (list.length > 0) hasMultiItems = true;
		for (let i = 0; i < list.length; i++) {
			const item = list[i];
			if (!item || typeof item !== "object" || Array.isArray(item)) {
				return { cwds: [], usesDefaultCwd: false, error: `Blocked subagent: invalid ${listKey}[${i}]` };
			}
			const itemCwd = (item as Record<string, unknown>).cwd;
			if (itemCwd === undefined) {
				usesDefaultCwd = true;
			} else {
				const err = collect(itemCwd, `${listKey}[${i}].cwd`);
				if (err) return { cwds: [], usesDefaultCwd: false, error: err };
			}
		}
	}
	if (!hasMultiItems && input.cwd === undefined) {
		usesDefaultCwd = true;
	}
	return { cwds: Array.from(seen), usesDefaultCwd };
}

export function evaluateGuard(
	tool: string,
	input: Record<string, unknown>,
	cwd: string,
	signal?: AbortSignal,
	options: { scriptPath?: string; timeoutMs?: number } = {},
): Promise<GuardResponse> {
	const scriptPath = options.scriptPath ?? resolveGuardScript();
	const timeoutMs = options.timeoutMs ?? GUARD_TIMEOUT_MS;
	if (signal?.aborted) {
		return Promise.resolve({ decision: "deny", reason: "Guard check aborted (fail closed)" });
	}

	return new Promise((resolve) => {
		let settled = false;
		let timedOut = false;
		let aborted = false;
		let stdout = "";
		let stdoutBytes = 0;
		let stdoutOverflow = false;
		let stderr = "";
		let stderrBytes = 0;
		let killTimer: ReturnType<typeof setTimeout> | undefined;

		const finish = (response: GuardResponse) => {
			if (settled) return;
			settled = true;
			clearTimeout(timeoutTimer);
			if (killTimer) clearTimeout(killTimer);
			signal?.removeEventListener("abort", onAbort);
			resolve(response);
		};

		let proc: ReturnType<typeof spawn>;
		try {
			proc = spawn(resolvePython(), ["-I", "-S", scriptPath, "pi"], {
				shell: false,
				stdio: ["pipe", "pipe", "pipe"],
			});
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			resolve({ decision: "deny", reason: `Guard engine unavailable (${scriptPath}: ${msg})` });
			return;
		}

		const terminate = () => {
			if (proc.exitCode !== null || proc.signalCode !== null) return;
			proc.kill("SIGTERM");
			killTimer = setTimeout(() => {
				if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
			}, 1_000);
			unrefTimer(killTimer);
		};

		const onAbort = () => {
			aborted = true;
			terminate();
		};

		const timeoutTimer = setTimeout(() => {
			timedOut = true;
			terminate();
		}, timeoutMs);
		unrefTimer(timeoutTimer);

		signal?.addEventListener("abort", onAbort, { once: true });

		proc.stdout.setEncoding("utf8");
		proc.stderr.setEncoding("utf8");
		proc.stdout.on("data", (chunk: string) => {
			if (stdoutOverflow) return;
			const chunkBytes = Buffer.byteLength(chunk, "utf8");
			if (stdoutBytes + chunkBytes > MAX_STDOUT_BYTES) {
				stdoutOverflow = true;
				return;
			}
			stdout += chunk;
			stdoutBytes += chunkBytes;
		});
		proc.stderr.on("data", (chunk: string) => {
			const remaining = MAX_STDERR_BYTES - stderrBytes;
			if (remaining <= 0) return;
			const chunkBytes = Buffer.byteLength(chunk, "utf8");
			if (chunkBytes > remaining) {
				stderr += Buffer.from(chunk, "utf8").subarray(0, remaining).toString("utf8");
				stderrBytes = MAX_STDERR_BYTES;
				return;
			}
			stderr += chunk;
			stderrBytes += chunkBytes;
		});
		proc.stdin.on?.("error", () => {});
		proc.on("error", (error: Error) => {
			finish({ decision: "deny", reason: `Guard engine unavailable (${scriptPath}: ${error.message})` });
		});
		proc.on("close", (code: number | null, termSignal: NodeJS.Signals | null) => {
			if (aborted) {
				finish({ decision: "deny", reason: "Guard check aborted (fail closed)" });
				return;
			}
			if (timedOut) {
				finish({ decision: "deny", reason: `Guard engine timed out after ${timeoutMs}ms (${scriptPath})` });
				return;
			}
			if (stdoutOverflow) {
				finish({ decision: "deny", reason: `Guard engine output exceeded ${MAX_STDOUT_BYTES} bytes (${scriptPath})` });
				return;
			}
			if (code !== 0 || termSignal || !stdout.trim()) {
				const detail = termSignal ? `signal ${termSignal}` : `exit ${code ?? "unknown"}`;
				const errSnippet = stderr.trim().replace(/\s+/g, " ").slice(0, 160);
				const suffix = errSnippet ? `: ${errSnippet}` : "";
				finish({ decision: "deny", reason: `Guard engine unavailable (${scriptPath}, ${detail}${suffix})` });
				return;
			}
			try {
				const parsed = JSON.parse(stdout) as Partial<GuardResponse>;
				if (parsed.decision === "allow" || parsed.decision === "deny" || parsed.decision === "confirm") {
					finish(parsed as GuardResponse);
					return;
				}
			} catch {
				/* fall through to fail closed */
			}
			finish({ decision: "deny", reason: `Guard engine returned invalid response (${scriptPath})` });
		});

		proc.stdin.end(JSON.stringify({ tool, input, cwd }));
	});
}

export default function (pi: ExtensionAPI) {
	pi.on("tool_call", async (event, ctx) => {
		if (!GUARDED_TOOLS.has(event.toolName)) return undefined;
		const input = (event.input ?? {}) as Record<string, unknown>;

		if (event.toolName === "powershell") {
			const reason = "Blocked unsupported shell tool: powershell";
			if (ctx.hasUI) ctx.ui.notify(reason, "warning");
			return { block: true, reason };
		}

		if (event.toolName === "subagent") {
			const { cwds, usesDefaultCwd, error } = extractSubagentCwds(input);
			if (error) {
				if (ctx.hasUI) ctx.ui.notify(error, "warning");
				return { block: true, reason: error };
			}
			// Always probe ctx.cwd whenever any task/step omits cwd (or no explicit cwds exist) so protected ctx.cwd and missing guard.py fail closed.
			const probes: Array<string | undefined> = [...(usesDefaultCwd || cwds.length === 0 ? [undefined] : []), ...cwds];
			for (const targetCwd of probes) {
				const probeInput: Record<string, unknown> = targetCwd
					? { command: "mkdir -p .", cwd: targetCwd }
					: { command: "mkdir -p ." };
				const hit = await evaluateGuard("bash", probeInput, ctx.cwd, ctx.signal);
				if (hit.decision !== "allow") {
					const reason = hit.label
						? `Blocked subagent cwd: ${hit.label}`
						: (hit.reason ?? `Blocked subagent cwd (${targetCwd ?? ctx.cwd})`);
					if (ctx.hasUI) ctx.ui.notify(`Blocked subagent: ${hit.label ?? reason}`, "warning");
					return { block: true, reason };
				}
			}
			return undefined;
		}

		const pathErr = validateToolPathArgs(event.toolName, input);
		if (pathErr) {
			if (ctx.hasUI) ctx.ui.notify(pathErr, "warning");
			return { block: true, reason: pathErr };
		}

		const hit = await evaluateGuard(event.toolName, input, ctx.cwd, ctx.signal);
		if (hit.decision === "allow") return undefined;
		if (hit.decision === "deny") {
			const reason = hit.reason ?? "Blocked by fmind-dot-guard";
			if (ctx.hasUI) ctx.ui.notify(`Blocked ${event.toolName}: ${hit.label ?? reason}`, "warning");
			return { block: true, reason };
		}
		const label = hit.label ?? "dangerous command";
		if (!ctx.hasUI) {
			return { block: true, reason: `Blocked dangerous ${event.toolName} call (${label}) in non-interactive mode` };
		}
		const allowed = await ctx.ui.confirm(`Confirm ${event.toolName}: ${label}`, `Command:\n${hit.preview ?? ""}`, {
			signal: ctx.signal,
		});
		return allowed ? undefined : { block: true, reason: `Blocked by user (${label})` };
	});
}
