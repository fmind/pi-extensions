/**
 * Subagent Tool - Delegate tasks to specialized agents
 *
 * Spawns a separate `pi` process for each subagent invocation, giving it an isolated
 * context window. Supports single, parallel, and chain modes over JSON mode output.
 */

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { StringEnum } from "@earendil-works/pi-ai";
import { CONFIG_DIR_NAME, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { sanitizeTerminalText, toolError } from "../shared.ts";
import {
	type AgentConfig,
	type AgentDiscoveryResult,
	discoverAgents,
	isAgentScope,
	type ResolvedAgent,
	resolveAgent,
} from "./agents.ts";
import { renderSubagentCall, renderSubagentResult } from "./render.ts";
import { type DispatchDefaults, type RunAgentOptions, type RunSingleAgentParams, runSingleAgent } from "./runner.ts";
import {
	createResult,
	formatFailureStatus,
	getFinalOutput,
	getResultOutput,
	isFailedResult,
	MAX_CHAIN_STEPS,
	MAX_CHAIN_TASK_BYTES,
	MAX_PARALLEL_TASKS,
	mapWithConcurrencyLimit,
	resolveParallelConcurrency,
	type SingleResult,
	type SubagentDetails,
	truncateChainPrevious,
	truncateModelOutput,
	truncateParallelOutput,
} from "./utils.ts";

const PARALLEL_TOTAL_BUDGET_BYTES = 48 * 1024;
const DEFAULT_SHUTDOWN_GRACE_MS = 1_500;
const MAX_PROMPT_USER_AGENTS = 24;
const PREVIOUS_PLACEHOLDER = "{previous}";

type TaskInput = { agent: string; task: string; cwd?: string };
type SubagentUpdateFn = ((partial: AgentToolResult<SubagentDetails>) => void) | undefined;

interface PendingProjectAgent {
	agent: AgentConfig;
	realPath: string;
	digest: string;
	shadowsUserAgent: boolean;
}

const TaskItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task to delegate to the agent" }),
	cwd: Type.Optional(Type.String({ description: "Working directory inside the workspace for the agent process" })),
});

const ChainItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task with optional {previous} placeholder for prior output" }),
	cwd: Type.Optional(Type.String({ description: "Working directory inside the workspace for the agent process" })),
});

const AgentScopeSchema = StringEnum(["user", "project", "both"] as const, {
	description: 'Which agent directories to use. Default: "user". Use "both" to include project-local agents.',
	default: "user",
});

const SubagentParams = Type.Object({
	agent: Type.Optional(Type.String({ description: "Name of the agent to invoke (for single mode)" })),
	task: Type.Optional(Type.String({ description: "Task to delegate (for single mode)" })),
	tasks: Type.Optional(Type.Array(TaskItem, { description: "Array of {agent, task} for parallel execution" })),
	chain: Type.Optional(Type.Array(ChainItem, { description: "Array of {agent, task} for sequential execution" })),
	agentScope: Type.Optional(AgentScopeSchema),
	cwd: Type.Optional(Type.String({ description: "Working directory inside the workspace (single mode)" })),
});

function makeDetails(mode: SubagentDetails["mode"], results: SingleResult[]): SubagentDetails {
	return { mode, results };
}

export interface SubagentExtensionOptions extends Omit<RunAgentOptions, "registerCleanup"> {
	shutdownGraceMs?: number;
}

interface SessionState {
	abort: AbortController;
	runs: Set<Promise<SingleResult>>;
	cleanups: Set<() => void>;
}

function createSessionState(): SessionState {
	return { abort: new AbortController(), runs: new Set(), cleanups: new Set() };
}

export default function (pi: ExtensionAPI, defaultRunOptions: SubagentExtensionOptions = {}) {
	// Session cache of interactively approved project-local agents keyed by realPath -> content SHA-256.
	// Never rely on ctx.isProjectTrusted(), because Pi does not include .pi/agents/ in its trust triggers.
	const approvedProjectAgents = new Map<string, string>();
	let sessionState = createSessionState();

	const trackRun = (state: SessionState, params: RunSingleAgentParams): Promise<SingleResult> => {
		const options: RunAgentOptions = {
			...defaultRunOptions,
			...params.options,
			registerCleanup(reap) {
				state.cleanups.add(reap);
				return () => {
					state.cleanups.delete(reap);
				};
			},
		};
		const promise = runSingleAgent({ ...params, options });
		state.runs.add(promise);
		void promise.finally(() => {
			state.runs.delete(promise);
		});
		return promise;
	};

	pi.on("session_shutdown", async () => {
		const prev = sessionState;
		sessionState = createSessionState();
		approvedProjectAgents.clear();
		prev.abort.abort();
		const pending = Array.from(prev.runs);
		if (pending.length === 0) return;
		let graceTimer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				Promise.allSettled(pending),
				new Promise<void>((resolve) => {
					graceTimer = setTimeout(resolve, defaultRunOptions.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS);
					(graceTimer as { unref?: () => void }).unref?.();
				}),
			]);
		} finally {
			if (graceTimer) clearTimeout(graceTimer);
		}
		for (const cleanup of Array.from(prev.cleanups)) {
			try {
				cleanup();
			} catch {
				/* ignore cleanup failure */
			}
		}
	});

	async function confirmProjectScopedAgents(
		ctx: ExtensionContext,
		selectedAgents: ResolvedAgent[],
		userAgentNames: ReadonlySet<string>,
		signal?: AbortSignal,
	): Promise<boolean> {
		const pending: PendingProjectAgent[] = [];
		const seenPaths = new Set<string>();
		for (const resolved of selectedAgents) {
			const agent = resolved.agent;
			if (agent?.source !== "project") continue;
			// Reuse canonical path and SHA-256 captured at parse time to avoid TOCTOU re-reads.
			const realPath = agent.realPath;
			const digest = agent.contentSha256;
			if (!realPath || !digest) return false;
			if (seenPaths.has(realPath)) continue;
			seenPaths.add(realPath);
			if (approvedProjectAgents.get(realPath) === digest) continue;
			pending.push({ agent, realPath, digest, shadowsUserAgent: userAgentNames.has(agent.name) });
		}
		if (pending.length === 0) return true;
		if (!ctx.hasUI) return false;
		const sources = pending
			.map(({ agent, realPath, shadowsUserAgent }) => {
				const shadowNote = shadowsUserAgent ? " [shadows built-in/user agent]" : "";
				const toolsLabel = agent.tools?.length ? agent.tools.join(", ") : "default";
				const mcpLabel = agent.tools?.some((t) => t.startsWith("mcp__")) ? "enabled" : "disabled";
				const modelLabel = agent.model ?? "inherit";
				const thinkingLabel = agent.thinking ? `; thinking: ${agent.thinking}` : "";
				return `- ${sanitizeTerminalText(agent.name, true)}${shadowNote}: ${sanitizeTerminalText(realPath, true)} (tools: ${sanitizeTerminalText(toolsLabel, true)}; model: ${sanitizeTerminalText(modelLabel, true)}${thinkingLabel}; mcp: ${mcpLabel})`;
			})
			.join("\n");
		const approved = await ctx.ui.confirm(
			"Run project-local agents?",
			`Sources:\n${sources}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
			{ signal },
		);
		if (!approved || signal?.aborted) return false;
		for (const entry of pending) approvedProjectAgents.set(entry.realPath, entry.digest);
		return true;
	}

	async function executeChain(
		state: SessionState,
		chainSteps: TaskInput[],
		resolvedChain: ResolvedAgent[],
		dispatchDefaults: DispatchDefaults,
		runSignal: AbortSignal,
		onUpdate: SubagentUpdateFn,
	): Promise<AgentToolResult<SubagentDetails>> {
		const results: SingleResult[] = [];
		let previousOutput = "";
		for (let i = 0; i < chainSteps.length; i++) {
			const step = chainSteps[i]!;
			const safePrevious = truncateChainPrevious(previousOutput);
			const placeholderCount = step.task.match(/\{previous\}/g)?.length ?? 0;
			const expandedBytes =
				Buffer.byteLength(step.task, "utf8") +
				placeholderCount * (Buffer.byteLength(safePrevious, "utf8") - PREVIOUS_PLACEHOLDER.length);
			if (expandedBytes > MAX_CHAIN_TASK_BYTES) {
				const failed = createResult(step.agent, step.task, "failed", {
					step: i + 1,
					errorMessage: `Chain step ${i + 1} expanded task exceeds ${MAX_CHAIN_TASK_BYTES} bytes.`,
				});
				results.push(failed);
				return toolError(
					`Chain stopped at step ${i + 1} (${step.agent}): ${failed.errorMessage}`,
					makeDetails("chain", results),
				);
			}
			const expandedTask = placeholderCount > 0 ? step.task.replace(/\{previous\}/g, () => safePrevious) : step.task;
			const onProgress = onUpdate
				? (current: SingleResult) => {
						onUpdate({
							content: [{ type: "text", text: getFinalOutput(current.messages) || "(running...)" }],
							details: makeDetails("chain", [...results, current]),
						});
					}
				: undefined;
			const result = await trackRun(state, {
				pi,
				dispatchDefaults,
				resolvedAgent: resolvedChain[i]!,
				agentName: step.agent,
				task: expandedTask,
				step: i + 1,
				signal: runSignal,
				onProgress,
			});
			results.push(result);
			if (isFailedResult(result)) {
				const msg = `Chain stopped at step ${i + 1} (${step.agent}): ${getResultOutput(result)}`;
				return toolError(truncateModelOutput(msg), makeDetails("chain", results));
			}
			previousOutput = getFinalOutput(result.messages);
		}
		const lastOut = getFinalOutput(results[results.length - 1]!.messages) || "(no output)";
		return {
			content: [{ type: "text", text: truncateModelOutput(lastOut) }],
			details: makeDetails("chain", results),
		};
	}

	async function executeParallel(
		state: SessionState,
		parallelTasks: TaskInput[],
		resolvedTasks: ResolvedAgent[],
		dispatchDefaults: DispatchDefaults,
		ctx: ExtensionContext,
		runSignal: AbortSignal,
		onUpdate: SubagentUpdateFn,
	): Promise<AgentToolResult<SubagentDetails>> {
		const allResults: SingleResult[] = parallelTasks.map((t) => createResult(t.agent, t.task, "pending"));
		const emitParallelUpdate = () => {
			if (!onUpdate) return;
			const running = allResults.filter((r) => r.status === "running").length;
			const pending = allResults.filter((r) => r.status === "pending").length;
			const done = allResults.length - running - pending;
			try {
				onUpdate({
					content: [
						{
							type: "text",
							text: `Parallel: ${done}/${allResults.length} done, ${running} running, ${pending} pending...`,
						},
					],
					details: makeDetails("parallel", [...allResults]),
				});
			} catch {
				/* ignore disposed UI callback during shutdown */
			}
		};
		const concurrency = resolveParallelConcurrency(ctx.model?.provider, {
			baseUrl: ctx.model?.baseUrl,
			taskModels: resolvedTasks.map((r) => r.agent?.model),
		});
		const results = await mapWithConcurrencyLimit(parallelTasks, concurrency, async (t, index) => {
			const result = await trackRun(state, {
				pi,
				dispatchDefaults,
				resolvedAgent: resolvedTasks[index]!,
				agentName: t.agent,
				task: t.task,
				signal: runSignal,
				onProgress(current) {
					allResults[index] = current;
					emitParallelUpdate();
				},
			});
			allResults[index] = result;
			emitParallelUpdate();
			return result;
		});
		const successCount = results.filter((r) => !isFailedResult(r)).length;
		const perTaskBudget = Math.floor(PARALLEL_TOTAL_BUDGET_BYTES / results.length);
		const summaries = results.map((r) => {
			const status = isFailedResult(r) ? formatFailureStatus(r) : r.status;
			return `### [${r.agent}] ${status}\n\n${truncateParallelOutput(getResultOutput(r), perTaskBudget)}`;
		});
		const text = truncateModelOutput(
			`Parallel: ${successCount}/${results.length} succeeded\n\n${summaries.join("\n\n---\n\n")}`,
		);
		const details = makeDetails("parallel", results);
		if (results.some(isFailedResult)) {
			return toolError(text, details);
		}
		return {
			content: [{ type: "text", text }],
			details,
		};
	}

	async function executeSingle(
		state: SessionState,
		agentName: string,
		task: string,
		resolvedSingle: ResolvedAgent,
		dispatchDefaults: DispatchDefaults,
		runSignal: AbortSignal,
		onUpdate: SubagentUpdateFn,
	): Promise<AgentToolResult<SubagentDetails>> {
		const onProgress = onUpdate
			? (current: SingleResult) => {
					onUpdate({
						content: [{ type: "text", text: getFinalOutput(current.messages) || "(running...)" }],
						details: makeDetails("single", [current]),
					});
				}
			: undefined;
		const result = await trackRun(state, {
			pi,
			dispatchDefaults,
			resolvedAgent: resolvedSingle,
			agentName,
			task,
			signal: runSignal,
			onProgress,
		});
		const failed = isFailedResult(result);
		const text = truncateModelOutput(
			failed
				? `Agent ${formatFailureStatus(result)}: ${getResultOutput(result)}`
				: getFinalOutput(result.messages) || "(no output)",
		);
		const details = makeDetails("single", [result]);
		return failed ? toolError(text, details) : { content: [{ type: "text", text }], details };
	}

	pi.on("before_agent_start", (event, ctx) => {
		const opts = event.systemPromptOptions;
		if (!opts?.sections) return;
		if (!opts.selectedTools?.includes("subagent")) {
			delete opts.sections.subagents;
			return;
		}
		const customAgents = discoverAgents(ctx.cwd, "user").agents.filter((a) => !a.filePath.startsWith("<builtin:"));
		if (customAgents.length === 0) {
			delete opts.sections.subagents;
			return;
		}
		const lines = customAgents.slice(0, MAX_PROMPT_USER_AGENTS).map((a) => {
			const name = sanitizeTerminalText(a.name, true);
			const desc = sanitizeTerminalText(a.description, true);
			const tools = a.tools?.length ? a.tools.join(", ") : "default";
			const model = a.model ? `; model: ${sanitizeTerminalText(a.model, true)}` : "";
			const thinking = a.thinking ? `; thinking: ${sanitizeTerminalText(a.thinking, true)}` : "";
			return `- ${name}: ${desc} (tools: ${tools}${model}${thinking})`;
		});
		if (customAgents.length > MAX_PROMPT_USER_AGENTS) {
			lines.push(`- (+${customAgents.length - MAX_PROMPT_USER_AGENTS} more user agents in ${CONFIG_DIR_NAME}/agents)`);
		}
		opts.sections.subagents = ["Available user subagents (invoke with the `subagent` tool):", ...lines].join("\n");
	});

	pi.registerCommand?.("agents", {
		description: "List discovered subagents (built-in, user, and project)",
		getArgumentCompletions(prefix) {
			const normalized = prefix.trim().toLowerCase();
			const items = (["user", "project", "both"] as const)
				.filter((scope) => scope.startsWith(normalized))
				.map((scope) => ({ value: scope, label: scope }));
			return items.length > 0 ? items : null;
		},
		handler(args, ctx) {
			const scope = args.trim() || "both";
			if (!isAgentScope(scope)) {
				ctx.ui.notify("Usage: /agents [user|project|both]", "warning");
				return;
			}
			const userAgents = scope !== "project" ? discoverAgents(ctx.cwd, "user").agents : [];
			const projectAgents = scope !== "user" ? discoverAgents(ctx.cwd, "project").agents : [];
			const userNames = new Set(
				(scope === "project" ? discoverAgents(ctx.cwd, "user").agents : userAgents).map((a) => a.name),
			);
			const formatLine = (agent: AgentConfig, tags: string[]): string => {
				const toolsLabel = agent.tools?.length ? sanitizeTerminalText(agent.tools.join(", "), true) : "default";
				const modelClause = agent.model ? ` [model: ${sanitizeTerminalText(agent.model, true)}]` : "";
				const thinkingClause = agent.thinking ? ` [thinking: ${sanitizeTerminalText(agent.thinking, true)}]` : "";
				return `- ${sanitizeTerminalText(agent.name, true)} (${tags.join(", ")}): ${toolsLabel}${modelClause}${thinkingClause}`;
			};
			const lines: string[] = [];
			for (const agent of userAgents) {
				lines.push(formatLine(agent, [agent.filePath.startsWith("<builtin:") ? "builtin" : "user"]));
			}
			for (const agent of projectAgents) {
				const tags = ["project"];
				if (
					agent.realPath &&
					agent.contentSha256 &&
					approvedProjectAgents.get(agent.realPath) === agent.contentSha256
				) {
					tags.push("approved");
				}
				if (userNames.has(agent.name)) {
					tags.push("shadows user");
				}
				lines.push(formatLine(agent, tags));
			}
			ctx.ui.notify(lines.length > 0 ? lines.join("\n") : `No subagents found for scope: ${scope}.`, "info");
		},
	});

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate tasks to specialized subagents with isolated context.",
			`Built-in agents: research (read-only codebase) and worker (scoped edits/tests), plus any user agents in ${CONFIG_DIR_NAME}/agents.`,
			"Modes: single (agent + task), parallel (tasks array), chain (sequential with {previous} placeholder).",
			`Default agent scope is "user". To include project-local agents in ${CONFIG_DIR_NAME}/agents, set agentScope: "both" (or "project").`,
		].join(" "),
		promptSnippet:
			"Delegate isolated tasks to subagents (built-in research/worker or user agents) in single, parallel, or chain mode",
		promptGuidelines: [
			"Use subagent to isolate codebase research, scoped edits, or fresh-context reviews without crowding the main conversation.",
			`Keep agentScope at "user" unless project-local agents in ${CONFIG_DIR_NAME}/agents are explicitly needed.`,
		],
		exposure: "model-only",
		parameters: SubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const rawScope = params.agentScope ?? "user";
			if (!isAgentScope(rawScope)) {
				return toolError(
					`Invalid agentScope: ${String(rawScope)}. Expected "user", "project", or "both".`,
					makeDetails("single", []),
				);
			}
			const agentScope = rawScope;
			const currentState = sessionState;
			const runSignal = signal ? AbortSignal.any([signal, currentState.abort.signal]) : currentState.abort.signal;
			const dispatchDefaults: DispatchDefaults = {
				model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
				thinkingLevel: ctx.thinkingLevel,
				contextTrusted: ctx.isProjectTrusted(),
			};
			const hasChain = (params.chain?.length ?? 0) > 0;
			const hasTasks = (params.tasks?.length ?? 0) > 0;
			const hasSingle = Boolean(params.agent && params.task);

			if (Number(hasChain) + Number(hasTasks) + Number(hasSingle) !== 1) {
				const discovery = discoverAgents(ctx.cwd, agentScope);
				const available = discovery.agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
				return toolError(
					`Invalid parameters. Provide exactly one mode.\nAvailable agents: ${available}`,
					makeDetails("single", []),
				);
			}

			const chainSteps: TaskInput[] = params.chain ?? [];
			const parallelTasks: TaskInput[] = params.tasks ?? [];
			if (chainSteps.length > MAX_CHAIN_STEPS) {
				return toolError(
					`Too many chain steps (${chainSteps.length}). Max is ${MAX_CHAIN_STEPS}.`,
					makeDetails("chain", []),
				);
			}
			if (parallelTasks.length > MAX_PARALLEL_TASKS) {
				return toolError(
					`Too many parallel tasks (${parallelTasks.length}). Max is ${MAX_PARALLEL_TASKS}.`,
					makeDetails("parallel", []),
				);
			}

			const discoveryCache = new Map<string, AgentDiscoveryResult>();
			const resolvedChain = hasChain
				? chainSteps.map((step) => resolveAgent(ctx.cwd, agentScope, step.agent, step.cwd, discoveryCache))
				: [];
			const resolvedTasks = hasTasks
				? parallelTasks.map((t) => resolveAgent(ctx.cwd, agentScope, t.agent, t.cwd, discoveryCache))
				: [];
			const resolvedSingle = hasSingle
				? resolveAgent(ctx.cwd, agentScope, params.agent!, params.cwd, discoveryCache)
				: undefined;

			const selected = hasChain ? resolvedChain : hasTasks ? resolvedTasks : resolvedSingle ? [resolvedSingle] : [];
			if (selected.some((r) => r.agent?.source === "project")) {
				const userAgentNames = new Set(discoverAgents(ctx.cwd, "user").agents.map((a) => a.name));
				if (!(await confirmProjectScopedAgents(ctx, selected, userAgentNames, runSignal))) {
					return toolError(
						"Canceled: project-local agents not approved.",
						makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single", []),
					);
				}
			}

			if (hasChain) {
				return executeChain(currentState, chainSteps, resolvedChain, dispatchDefaults, runSignal, onUpdate);
			}
			if (hasTasks) {
				return executeParallel(currentState, parallelTasks, resolvedTasks, dispatchDefaults, ctx, runSignal, onUpdate);
			}
			return executeSingle(
				currentState,
				params.agent!,
				params.task!,
				resolvedSingle!,
				dispatchDefaults,
				runSignal,
				onUpdate,
			);
		},

		renderCall(args, theme, context) {
			return renderSubagentCall(args, theme, context);
		},

		renderResult(result, { expanded }, theme, context) {
			return renderSubagentResult(result, expanded, theme, context);
		},
	});
}
