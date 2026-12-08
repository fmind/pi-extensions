/**
 * Process spawning and JSONL event parsing for Pi's `subagent` extension.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type ExtensionAPI,
	getAgentDir,
	type JsonAgentSessionEvent,
	truncateHead,
} from "@earendil-works/pi-coding-agent";
import { type AgentConfig, type AgentScope, discoverAgents } from "./agents.ts";
import { type ChildStatus, getFinalOutput, type SingleResult, type SubagentDetails } from "./render.ts";
import { MAX_STDERR_BYTES, resolveSubagentTimeoutMs, truncateUtf8Bytes } from "./utils.ts";

const TRUNCATION_NOTICE_RESERVE = 256;
const POST_EXIT_CLOSE_GRACE_MS = 250;
const STDERR_TRUNCATED_SUFFIX = "\n[stderr truncated]";

export type OnUpdateCallback = (partial: AgentToolResult<SubagentDetails>) => void;

export interface DispatchDefaults {
	model?: string;
	thinkingLevel?: ThinkingLevel;
	contextTrusted?: boolean;
}

export interface RunAgentOptions {
	timeoutMs?: number;
	postExitGraceMs?: number;
	activePids?: Set<number>;
	invocation?: (args: string[]) => { command: string; args: string[] };
}

interface ProcessOutcome {
	code: number | null;
	signal: NodeJS.Signals | null;
	spawnError?: Error;
}

export interface ResolvedAgent {
	agent?: AgentConfig;
	available: AgentConfig[];
	cwd: string;
	cwdError?: string;
}

function unrefTimer(timer: unknown): void {
	(timer as { unref?: () => void } | undefined)?.unref?.();
}

function isInsideOrEqual(parentDir: string, candidate: string): boolean {
	const rel = path.relative(parentDir, candidate);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function truncateModelOutput(output: string): string {
	const initial = truncateHead(output);
	if (!initial.truncated) return output;
	const body = truncateHead(output, {
		maxLines: DEFAULT_MAX_LINES - 2,
		maxBytes: DEFAULT_MAX_BYTES - TRUNCATION_NOTICE_RESERVE,
	});
	const notice = `[Output truncated: ${initial.totalBytes - body.outputBytes} bytes omitted. Full output preserved in tool details.]`;
	return body.content ? `${body.content}\n\n${notice}` : notice;
}

async function writePromptToTempFile(agentName: string, prompt: string): Promise<{ dir: string; filePath: string }> {
	const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
	const safeName = agentName.replace(/[^\w.-]+/g, "_");
	const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
	await fs.promises.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
	return { dir: tmpDir, filePath };
}

export function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	// Bun-compiled binaries report their embedded entry as argv[1]: "/$bunfs/root/..." on
	// POSIX and "B:/~BUN/root/..." on Windows. fs.existsSync() resolves these inside Bun.
	const isBunVirtualScript =
		currentScript !== undefined &&
		(currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}
	const execName = path.basename(process.execPath).toLowerCase();
	return /^(node|bun)(\.exe)?$/.test(execName) ? { command: "pi", args } : { command: process.execPath, args };
}

export function resolveAgent(defaultCwd: string, scope: AgentScope, name: string, cwd?: string): ResolvedAgent {
	let realBase: string;
	try {
		realBase = fs.realpathSync(defaultCwd);
	} catch {
		return { available: [], cwd: path.resolve(defaultCwd), cwdError: `Invalid workspace directory: ${defaultCwd}` };
	}

	const candidate = path.resolve(realBase, cwd ?? ".");
	let realTarget: string;
	try {
		if (!fs.statSync(candidate).isDirectory()) {
			return { available: [], cwd: realBase, cwdError: `Subagent cwd is not a directory: ${cwd}` };
		}
		realTarget = fs.realpathSync(candidate);
	} catch {
		return { available: [], cwd: realBase, cwdError: `Subagent cwd does not exist: ${cwd ?? defaultCwd}` };
	}

	if (!isInsideOrEqual(realBase, realTarget)) {
		return {
			available: [],
			cwd: realBase,
			cwdError: `Subagent cwd must stay inside the current workspace (${realBase}): ${cwd}`,
		};
	}

	const discovery = discoverAgents(realTarget, scope);
	return {
		agent: discovery.agents.find((c) => c.name === name),
		available: discovery.agents,
		cwd: realTarget,
	};
}

export function createResult(
	agent: string,
	task: string,
	status: ChildStatus,
	options: { agentSource?: "user" | "project" | "unknown"; model?: string; step?: number; errorMessage?: string } = {},
): SingleResult {
	return {
		agent,
		agentSource: options.agentSource ?? "unknown",
		task,
		status,
		exitCode: null,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		model: options.model,
		errorMessage: options.errorMessage,
		step: options.step,
	};
}

export function applyJsonSessionLine(
	line: string,
	currentResult: SingleResult,
	pi: ExtensionAPI,
	agentName: string,
): boolean {
	if (!line.trim()) return false;
	let event: JsonAgentSessionEvent;
	try {
		event = JSON.parse(line) as JsonAgentSessionEvent;
	} catch {
		return false;
	}
	if (!event || typeof event !== "object" || event.type !== "message_end") return false;
	const eventMessage = event.message;
	if (!eventMessage || typeof eventMessage !== "object" || eventMessage.role !== "assistant") {
		return false;
	}
	const message = (!Array.isArray(eventMessage.content) ? { ...eventMessage, content: [] } : eventMessage) as Message;
	currentResult.messages.push(message);
	if (message.role === "assistant") {
		currentResult.usage.turns++;
		if (message.usage) {
			currentResult.usage.input += message.usage.input ?? 0;
			currentResult.usage.output += message.usage.output ?? 0;
			currentResult.usage.cacheRead += message.usage.cacheRead ?? 0;
			currentResult.usage.cacheWrite += message.usage.cacheWrite ?? 0;
			currentResult.usage.cost += message.usage.cost?.total ?? 0;
			currentResult.usage.contextTokens = message.usage.totalTokens ?? 0;
		}
		if (!currentResult.model) currentResult.model = message.model;
		currentResult.stopReason = message.stopReason;
		currentResult.errorMessage = message.errorMessage;
		if (message.provider && message.model && message.usage) {
			pi.appendUsage({
				kind: "subagent",
				provider: message.provider,
				model: message.model,
				usage: message.usage,
				note: agentName,
			});
		}
	}
	return true;
}

export async function runSingleAgent(
	pi: ExtensionAPI,
	dispatchDefaults: DispatchDefaults,
	resolvedAgent: ResolvedAgent,
	agentName: string,
	task: string,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
	options: RunAgentOptions = {},
): Promise<SingleResult> {
	if (signal?.aborted) {
		return createResult(agentName, task, "aborted", { step, errorMessage: "Subagent was aborted before starting" });
	}
	if (resolvedAgent.cwdError) {
		return createResult(agentName, task, "failed", { step, errorMessage: resolvedAgent.cwdError });
	}
	const agent = resolvedAgent.agent;
	if (!agent) {
		const available = resolvedAgent.available.map((candidate) => `"${candidate.name}"`).join(", ") || "none";
		return createResult(agentName, task, "failed", {
			step,
			errorMessage: `Unknown agent: "${agentName}". Available agents: ${available}.`,
		});
	}

	// Pass --no-approve unconditionally so isolated workers never silently load project extensions/MCP/settings.
	const args: string[] = ["--mode", "json", "-p", "--no-session", "--no-approve", "--exclude-tools", "subagent"];
	if (!dispatchDefaults.contextTrusted) {
		// Prevent untrusted repo AGENTS.override.md / AGENTS.md / CLAUDE.md from steering workers,
		// while preserving the user's own global AGENTS.md when present.
		args.push("--no-context-files");
		const globalAgentsFile = path.join(getAgentDir(), "AGENTS.md");
		try {
			if (fs.statSync(globalAgentsFile).isFile()) {
				args.push("--append-system-prompt", globalAgentsFile);
			}
		} catch {
			/* global AGENTS.md absent or unreadable */
		}
	}
	const model = agent.model ?? dispatchDefaults.model;
	if (model) args.push("--model", model);
	if (!agent.model && dispatchDefaults.thinkingLevel) args.push("--thinking", dispatchDefaults.thinkingLevel);
	if (agent.tools && agent.tools.length > 0) {
		args.push("--tools", agent.tools.join(","));
	}
	if (!agent.tools?.some((t) => t.startsWith("mcp__"))) {
		args.push("--no-mcp");
	}

	let tmpPromptDir: string | null = null;
	const currentResult = createResult(agentName, task, "running", { agentSource: agent.source, model, step });
	const emitUpdate = () => {
		onUpdate?.({
			content: [{ type: "text", text: getFinalOutput(currentResult.messages) || "(running...)" }],
			details: makeDetails([currentResult]),
		});
	};

	const timeoutMs = options.timeoutMs ?? resolveSubagentTimeoutMs();
	const postExitGraceMs = options.postExitGraceMs ?? POST_EXIT_CLOSE_GRACE_MS;

	try {
		if (agent.systemPrompt.trim()) {
			const tmp = await writePromptToTempFile(agent.name, agent.systemPrompt);
			tmpPromptDir = tmp.dir;
			args.push("--append-system-prompt", tmp.filePath);
		}
		if (signal?.aborted) {
			currentResult.status = "aborted";
			currentResult.errorMessage = "Subagent was aborted before starting";
			return currentResult;
		}

		args.push("--", `Task: ${task}`);
		emitUpdate();
		let wasAborted = false;
		let wasTimedOut = false;
		let stderrBytes = 0;
		let stderrTruncated = false;

		const outcome = await new Promise<ProcessOutcome>((resolve) => {
			const invocation = (options.invocation ?? getPiInvocation)(args);
			const useProcessGroup = process.platform !== "win32";
			let settled = false;
			let exited = false;
			let closed = false;
			let killTimer: ReturnType<typeof setTimeout> | undefined;
			let postExitTimer: ReturnType<typeof setTimeout> | undefined;
			let buffer = "";
			let proc: ReturnType<typeof spawn>;

			const killTree = (sig: NodeJS.Signals): boolean => {
				if (useProcessGroup && typeof proc.pid === "number" && proc.pid > 0) {
					try {
						process.kill(-proc.pid, sig);
						return true;
					} catch {
						/* fall back to direct child kill */
					}
				}
				return proc.kill(sig);
			};

			let trackedPid: number | undefined;

			const finish = (result: ProcessOutcome) => {
				if (settled) return;
				settled = true;
				closed = true;
				clearTimeout(timeoutTimer);
				if (killTimer) clearTimeout(killTimer);
				if (postExitTimer) clearTimeout(postExitTimer);
				if (signal) signal.removeEventListener("abort", abortProcess);
				if (trackedPid !== undefined) options.activePids?.delete(trackedPid);
				resolve(result);
			};

			const terminateProcess = (reason: "abort" | "timeout") => {
				if (closed || exited || proc.exitCode !== null || proc.signalCode !== null) return;
				if (!killTree("SIGTERM")) return;
				if (reason === "abort") wasAborted = true;
				else wasTimedOut = true;
				killTimer = setTimeout(() => {
					if (!closed && !exited) killTree("SIGKILL");
				}, 5_000);
				unrefTimer(killTimer);
			};

			const abortProcess = () => terminateProcess("abort");
			const timeoutTimer = setTimeout(() => terminateProcess("timeout"), timeoutMs);
			unrefTimer(timeoutTimer);

			try {
				proc = spawn(invocation.command, invocation.args, {
					cwd: resolvedAgent.cwd,
					detached: useProcessGroup,
					shell: false,
					stdio: ["ignore", "pipe", "pipe"],
				});
			} catch (error) {
				finish({ code: null, signal: null, spawnError: error instanceof Error ? error : new Error(String(error)) });
				return;
			}
			if (typeof proc.pid === "number" && proc.pid > 0) {
				trackedPid = proc.pid;
				options.activePids?.add(trackedPid);
			}

			const flushBuffer = () => {
				if (!buffer) return;
				const remaining = buffer;
				buffer = "";
				if (applyJsonSessionLine(remaining, currentResult, pi, agentName)) emitUpdate();
			};

			proc.stdout?.setEncoding("utf8");
			proc.stderr?.setEncoding("utf8");
			proc.stdout?.on("data", (data: string) => {
				if (settled) return;
				const lines = data.split("\n");
				lines[0] = buffer + lines[0];
				buffer = lines.pop() || "";
				for (const line of lines) {
					if (applyJsonSessionLine(line, currentResult, pi, agentName)) emitUpdate();
				}
			});
			proc.stderr?.on("data", (data: string) => {
				if (settled || stderrTruncated) return;
				const remaining = MAX_STDERR_BYTES - stderrBytes;
				const chunkBytes = Buffer.byteLength(data, "utf8");
				if (chunkBytes > remaining) {
					if (remaining > 0) {
						const { text } = truncateUtf8Bytes(data, remaining);
						currentResult.stderr += text;
						stderrBytes += Buffer.byteLength(text, "utf8");
					}
					currentResult.stderr += STDERR_TRUNCATED_SUFFIX;
					stderrTruncated = true;
					return;
				}
				currentResult.stderr += data;
				stderrBytes += chunkBytes;
			});
			proc.on("exit", (code: number | null, terminationSignal: NodeJS.Signals | null) => {
				exited = true;
				// If a grandchild inherited stdio pipes, settle promptly after child exit instead of hanging forever.
				postExitTimer = setTimeout(() => {
					if (settled) return;
					flushBuffer();
					finish({ code, signal: terminationSignal });
					proc.stdout?.destroy?.();
					proc.stderr?.destroy?.();
					if ((wasAborted || wasTimedOut) && useProcessGroup && typeof proc.pid === "number" && proc.pid > 0) {
						try {
							process.kill(-proc.pid, "SIGKILL");
						} catch {
							/* process group already gone */
						}
					}
				}, postExitGraceMs);
				unrefTimer(postExitTimer);
			});
			proc.on("close", (code: number | null, terminationSignal: NodeJS.Signals | null) => {
				if (settled) return;
				flushBuffer();
				finish({ code, signal: terminationSignal });
			});
			proc.on("error", (error: Error) => {
				finish({ code: null, signal: null, spawnError: error });
			});

			if (signal) {
				if (signal.aborted) abortProcess();
				else signal.addEventListener("abort", abortProcess, { once: true });
			}
		});

		currentResult.exitCode = outcome.code;
		currentResult.terminationSignal = outcome.signal ?? undefined;
		if (wasAborted) {
			currentResult.status = "aborted";
			currentResult.errorMessage ||= "Subagent was aborted";
		} else if (wasTimedOut) {
			currentResult.status = "failed";
			currentResult.errorMessage ||= `Subagent timed out after ${timeoutMs}ms`;
		} else if (outcome.spawnError) {
			currentResult.status = "failed";
			currentResult.errorMessage = `Failed to spawn subagent: ${outcome.spawnError.message}`;
		} else if (outcome.signal) {
			currentResult.status = "failed";
			currentResult.errorMessage ||= `Subagent terminated by signal ${outcome.signal}`;
		} else if (outcome.code !== 0) {
			currentResult.status = "failed";
			currentResult.errorMessage ||= `Subagent exited with code ${outcome.code}`;
		} else if (currentResult.stopReason === "aborted") {
			currentResult.status = "aborted";
		} else if (currentResult.stopReason === "error") {
			currentResult.status = "failed";
		} else {
			currentResult.status = "completed";
		}
		return currentResult;
	} finally {
		if (tmpPromptDir) {
			try {
				fs.rmSync(tmpPromptDir, { recursive: true, force: true });
			} catch {
				/* ignore */
			}
		}
	}
}
