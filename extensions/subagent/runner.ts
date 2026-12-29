/**
 * Process spawning and JSONL event parsing for Pi's `subagent` extension.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { type ExtensionAPI, getAgentDir, type JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { type ResolvedAgent, revalidateWorkspaceCwd } from "./agents.ts";
import {
	compactAssistantMessage,
	createResult,
	MAX_STDERR_BYTES,
	MAX_STORED_MESSAGES,
	resolveSubagentTimeoutMs,
	type SingleResult,
	truncateUtf8Bytes,
} from "./utils.ts";

const POST_EXIT_CLOSE_GRACE_MS = 250;
const MAX_STDOUT_LINE_BYTES = 4 * 1024 * 1024;
const STDERR_TRUNCATED_SUFFIX = "\n[stderr truncated]";

export interface DispatchDefaults {
	model?: string;
	thinkingLevel?: ThinkingLevel;
	contextTrusted?: boolean;
}

export interface RunAgentOptions {
	timeoutMs?: number;
	postExitGraceMs?: number;
	postExitMaxDrainMs?: number;
	maxStdoutLineBytes?: number;
	registerCleanup?: (reap: () => void) => () => void;
	invocation?: (args: string[]) => { command: string; args: string[] };
}

export interface RunSingleAgentParams {
	pi: ExtensionAPI;
	dispatchDefaults: DispatchDefaults;
	resolvedAgent: ResolvedAgent;
	agentName: string;
	task: string;
	step?: number;
	signal?: AbortSignal;
	onProgress?: (result: SingleResult) => void;
	options?: RunAgentOptions;
}

interface ProcessOutcome {
	code: number | null;
	signal: NodeJS.Signals | null;
	spawnError?: Error;
}

function unrefTimer(timer: unknown): void {
	(timer as { unref?: () => void } | undefined)?.unref?.();
}

function formatTerminalError(cause: string, prior?: string): string {
	return prior && prior !== cause ? `${cause} (last error: ${prior})` : cause;
}

async function writePromptToTempFile(agentName: string, prompt: string): Promise<{ dir: string; filePath: string }> {
	const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-"));
	try {
		const safeName = agentName.replace(/[^\w.-]+/g, "_");
		const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
		await fs.promises.writeFile(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
		return { dir: tmpDir, filePath };
	} catch (error) {
		try {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		} catch {
			/* ignore cleanup failure */
		}
		throw error;
	}
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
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
	const message = (
		!Array.isArray(eventMessage.content) ? { ...eventMessage, content: [] } : eventMessage
	) as AssistantMessage;
	const compacted = compactAssistantMessage(message, currentResult.messages);
	currentResult.messages.push(compacted);
	if (currentResult.messages.length > MAX_STORED_MESSAGES) {
		currentResult.messages.splice(0, currentResult.messages.length - MAX_STORED_MESSAGES);
	}
	currentResult.usage.turns++;
	if (message.usage) {
		const input = message.usage.input ?? 0;
		const output = message.usage.output ?? 0;
		const cacheRead = message.usage.cacheRead ?? 0;
		const cacheWrite = message.usage.cacheWrite ?? 0;
		const costTotal = message.usage.cost?.total ?? 0;
		const totalTokens = message.usage.totalTokens ?? input + output + cacheRead + cacheWrite;
		currentResult.usage.input += input;
		currentResult.usage.output += output;
		currentResult.usage.cacheRead += cacheRead;
		currentResult.usage.cacheWrite += cacheWrite;
		currentResult.usage.cost += costTotal;
		currentResult.usage.contextTokens = message.usage.totalTokens ?? 0;
		if (message.provider && message.model && (totalTokens > 0 || costTotal > 0)) {
			try {
				pi.appendUsage({
					kind: "subagent",
					provider: message.provider,
					model: message.model,
					usage: {
						input,
						output,
						cacheRead,
						cacheWrite,
						...(message.usage.cacheWrite1h !== undefined ? { cacheWrite1h: message.usage.cacheWrite1h } : {}),
						...(message.usage.reasoning !== undefined ? { reasoning: message.usage.reasoning } : {}),
						totalTokens,
						cost: {
							input: message.usage.cost?.input ?? 0,
							output: message.usage.cost?.output ?? 0,
							cacheRead: message.usage.cost?.cacheRead ?? 0,
							cacheWrite: message.usage.cost?.cacheWrite ?? 0,
							total: costTotal,
						},
					},
					note: agentName,
				});
			} catch {
				/* ignore stale ExtensionAPI after session replacement/shutdown */
			}
		}
	}
	if (!currentResult.model) currentResult.model = message.model;
	currentResult.stopReason = message.stopReason;
	currentResult.errorMessage = message.errorMessage;
	return true;
}

export async function runSingleAgent({
	pi,
	dispatchDefaults,
	resolvedAgent,
	agentName,
	task,
	step,
	signal,
	onProgress,
	options = {},
}: RunSingleAgentParams): Promise<SingleResult> {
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
	const thinkingLevel = agent.thinking ?? (agent.model ? undefined : dispatchDefaults.thinkingLevel);
	if (thinkingLevel) args.push("--thinking", thinkingLevel);
	if (agent.tools && agent.tools.length > 0) {
		args.push("--tools", agent.tools.join(","));
	}
	if (!agent.tools?.some((t) => t.startsWith("mcp__"))) {
		args.push("--no-mcp");
	}

	let tmpPromptDir: string | null = null;
	const cleanupTmpPromptDir = () => {
		if (!tmpPromptDir) return;
		const dir = tmpPromptDir;
		tmpPromptDir = null;
		try {
			fs.rmSync(dir, { recursive: true, force: true });
		} catch {
			/* ignore */
		}
	};
	const currentResult = createResult(agentName, task, "running", { agentSource: agent.source, model, step });
	const emitUpdate = () => {
		try {
			onProgress?.(currentResult);
		} catch {
			/* ignore disposed UI callback during shutdown */
		}
	};

	const timeoutMs = options.timeoutMs ?? resolveSubagentTimeoutMs();
	const postExitGraceMs = options.postExitGraceMs ?? POST_EXIT_CLOSE_GRACE_MS;
	const postExitMaxDrainMs = options.postExitMaxDrainMs ?? Math.max(postExitGraceMs * 8, 2_000);
	const maxStdoutLineBytes = options.maxStdoutLineBytes ?? MAX_STDOUT_LINE_BYTES;

	try {
		if (agent.systemPrompt.trim()) {
			try {
				const tmp = await writePromptToTempFile(agent.name, agent.systemPrompt);
				tmpPromptDir = tmp.dir;
				args.push("--append-system-prompt", tmp.filePath);
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				currentResult.status = "failed";
				currentResult.errorMessage = `Failed to write subagent prompt file: ${msg}`;
				return currentResult;
			}
		}
		if (signal?.aborted) {
			currentResult.status = "aborted";
			currentResult.errorMessage = "Subagent was aborted before starting";
			return currentResult;
		}
		const recheckError = revalidateWorkspaceCwd(resolvedAgent);
		if (recheckError) {
			currentResult.status = "failed";
			currentResult.errorMessage = recheckError;
			return currentResult;
		}

		args.push("--", `Task: ${task}`);
		emitUpdate();
		let wasAborted = false;
		let wasTimedOut = false;
		let stderrBytes = 0;
		let stderrTruncated = false;

		const outcome = await new Promise<ProcessOutcome>((resolve) => {
			const useProcessGroup = process.platform !== "win32";
			let settled = false;
			let closed = false;
			let exited = false;
			let exitCode: number | null = null;
			let exitSignal: NodeJS.Signals | null = null;
			let postExitStartedAt = 0;
			let killTimer: ReturnType<typeof setTimeout> | undefined;
			let postExitTimer: ReturnType<typeof setTimeout> | undefined;
			let maxDrainTimer: ReturnType<typeof setTimeout> | undefined;
			let unregisterCleanup: (() => void) | undefined;
			let buffer = "";
			let bufferBytes = 0;
			let discardingLine = false;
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

			const reapProcessGroup = () => {
				if (useProcessGroup && typeof proc.pid === "number" && proc.pid > 0) {
					try {
						process.kill(-proc.pid, "SIGKILL");
					} catch {
						/* process group already gone */
					}
				}
			};

			const finish = (result: ProcessOutcome) => {
				if (settled) return;
				settled = true;
				closed = true;
				clearTimeout(timeoutTimer);
				if (killTimer) clearTimeout(killTimer);
				if (postExitTimer) clearTimeout(postExitTimer);
				if (maxDrainTimer) clearTimeout(maxDrainTimer);
				if (signal) signal.removeEventListener("abort", abortProcess);
				unregisterCleanup?.();
				unregisterCleanup = undefined;
				resolve(result);
			};

			const terminateProcess = (reason: "abort" | "timeout") => {
				if (closed || (reason === "timeout" && exited)) return;
				if (!killTree("SIGTERM")) return;
				if (reason === "abort") wasAborted = true;
				else wasTimedOut = true;
				if (!killTimer) {
					killTimer = setTimeout(() => {
						if (!closed) killTree("SIGKILL");
					}, 5_000);
					unrefTimer(killTimer);
				}
			};

			const finalizePostExit = () => {
				if (settled) return;
				flushBuffer();
				finish({ code: exitCode, signal: exitSignal });
				proc.stdout?.destroy?.();
				proc.stderr?.destroy?.();
				reapProcessGroup();
			};

			const schedulePostExit = () => {
				if (!exited || settled) return;
				const remainingDrain = Math.max(0, postExitMaxDrainMs - (performance.now() - postExitStartedAt));
				if (remainingDrain === 0) {
					if (postExitTimer) clearTimeout(postExitTimer);
					finalizePostExit();
					return;
				}
				if (postExitTimer) clearTimeout(postExitTimer);
				postExitTimer = setTimeout(finalizePostExit, Math.min(postExitGraceMs, remainingDrain));
				unrefTimer(postExitTimer);
			};

			const abortProcess = () => terminateProcess("abort");
			const timeoutTimer = setTimeout(() => terminateProcess("timeout"), timeoutMs);
			unrefTimer(timeoutTimer);

			try {
				const invocation = (options.invocation ?? getPiInvocation)(args);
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
			unregisterCleanup = options.registerCleanup?.(() => {
				killTree("SIGKILL");
				cleanupTmpPromptDir();
			});

			const flushBuffer = () => {
				if (discardingLine || !buffer) {
					buffer = "";
					bufferBytes = 0;
					discardingLine = false;
					return;
				}
				const remaining = buffer;
				buffer = "";
				bufferBytes = 0;
				if (applyJsonSessionLine(remaining, currentResult, pi, agentName)) emitUpdate();
			};

			proc.stdout?.setEncoding("utf8");
			proc.stderr?.setEncoding("utf8");
			proc.stdout?.on("data", (data: string) => {
				if (settled) return;
				let offset = 0;
				while (offset < data.length) {
					const nlIdx = data.indexOf("\n", offset);
					if (nlIdx === -1) {
						const tail = data.slice(offset);
						if (!discardingLine) {
							const tailBytes = Buffer.byteLength(tail, "utf8");
							if (bufferBytes + tailBytes > maxStdoutLineBytes) {
								buffer = "";
								bufferBytes = 0;
								discardingLine = true;
							} else {
								buffer += tail;
								bufferBytes += tailBytes;
							}
						}
						break;
					}
					const segment = data.slice(offset, nlIdx);
					offset = nlIdx + 1;
					if (discardingLine) {
						discardingLine = false;
						continue;
					}
					const segmentBytes = Buffer.byteLength(segment, "utf8");
					if (bufferBytes + segmentBytes > maxStdoutLineBytes) {
						buffer = "";
						bufferBytes = 0;
						continue;
					}
					const line = buffer ? buffer + segment : segment;
					buffer = "";
					bufferBytes = 0;
					if (applyJsonSessionLine(line, currentResult, pi, agentName)) emitUpdate();
				}
				if (exited) schedulePostExit();
			});
			proc.stderr?.on("data", (data: string) => {
				if (settled) return;
				if (!stderrTruncated) {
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
					} else {
						currentResult.stderr += data;
						stderrBytes += chunkBytes;
					}
					if (exited) schedulePostExit();
				}
			});
			proc.on("exit", (code: number | null, terminationSignal: NodeJS.Signals | null) => {
				if (settled) return;
				exited = true;
				exitCode = code;
				exitSignal = terminationSignal;
				clearTimeout(timeoutTimer);
				postExitStartedAt = performance.now();
				maxDrainTimer = setTimeout(finalizePostExit, postExitMaxDrainMs);
				unrefTimer(maxDrainTimer);
				// If a grandchild inherited stdio pipes, settle promptly after child exit while still draining active data.
				schedulePostExit();
			});
			proc.on("close", (code: number | null, terminationSignal: NodeJS.Signals | null) => {
				if (settled) return;
				flushBuffer();
				finish({ code, signal: terminationSignal });
				reapProcessGroup();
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
			currentResult.errorMessage = formatTerminalError("Subagent was aborted", currentResult.errorMessage);
		} else if (wasTimedOut) {
			currentResult.status = "failed";
			currentResult.timedOut = true;
			currentResult.errorMessage = formatTerminalError(
				`Subagent timed out after ${timeoutMs}ms`,
				currentResult.errorMessage,
			);
		} else if (outcome.spawnError) {
			currentResult.status = "failed";
			currentResult.errorMessage = `Failed to spawn subagent: ${outcome.spawnError.message}`;
		} else if (outcome.signal) {
			currentResult.status = "failed";
			currentResult.errorMessage = formatTerminalError(
				`Subagent terminated by signal ${outcome.signal}`,
				currentResult.errorMessage,
			);
		} else if (outcome.code !== 0) {
			currentResult.status = "failed";
			currentResult.errorMessage = formatTerminalError(
				`Subagent exited with code ${outcome.code}`,
				currentResult.errorMessage,
			);
		} else if (currentResult.stopReason === "aborted") {
			currentResult.status = "aborted";
		} else if (currentResult.stopReason === "error") {
			currentResult.status = "failed";
		} else {
			currentResult.status = "completed";
		}
		return currentResult;
	} finally {
		cleanupTmpPromptDir();
	}
}
