/**
 * Thin Pi tool-call guard shim delegating to the shared Python engine (`guard.py pi`).
 *
 * Keeps one canonical implementation for `~/.agents/guard-policy.json` across Antigravity and Pi,
 * failing closed if `guard.py` is unavailable or returns malformed JSON.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const GUARDED_TOOLS = new Set(["bash", "read", "write", "edit", "grep", "find", "ls", "transcribe_file"]);

interface GuardResponse {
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

export function evaluateGuard(tool: string, input: Record<string, unknown>, cwd: string): GuardResponse {
	const res = spawnSync(resolvePython(), ["-I", "-S", resolveGuardScript(), "pi"], {
		input: JSON.stringify({ tool, input, cwd }),
		encoding: "utf8",
		timeout: 5_000,
	});
	if (res.error || res.status !== 0 || !res.stdout) {
		return { decision: "deny", reason: "Guard engine unavailable (fail closed)" };
	}
	try {
		const parsed = JSON.parse(res.stdout) as Partial<GuardResponse>;
		if (parsed.decision === "allow" || parsed.decision === "deny" || parsed.decision === "confirm") {
			return parsed as GuardResponse;
		}
	} catch {
		/* fall through to fail closed */
	}
	return { decision: "deny", reason: "Guard engine returned invalid response" };
}

export default function (pi: ExtensionAPI) {
	pi.on("tool_call", async (event, ctx) => {
		if (!GUARDED_TOOLS.has(event.toolName)) return undefined;
		const hit = evaluateGuard(event.toolName, (event.input ?? {}) as Record<string, unknown>, ctx.cwd);
		if (hit.decision === "allow") return undefined;
		if (hit.decision === "deny") {
			const reason = hit.reason ?? "Blocked by fmind-dot-guard";
			if (ctx.hasUI) ctx.ui.notify(`Blocked ${event.toolName}: ${hit.label ?? reason}`, "warning");
			return { block: true, reason };
		}
		const label = hit.label ?? "dangerous command";
		if (!ctx.hasUI) {
			return { block: true, reason: `Blocked dangerous bash command (${label}) in non-interactive mode` };
		}
		const allowed = await ctx.ui.confirm(`Confirm bash: ${label}`, `Command:\n${hit.preview ?? ""}`);
		return allowed ? undefined : { block: true, reason: `Blocked by user (${label})` };
	});
}
