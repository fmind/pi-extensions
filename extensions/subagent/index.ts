/**
 * Subagent Tool - Delegate tasks to specialized agents
 *
 * Spawns a separate `pi` process for each subagent invocation, giving it an isolated
 * context window. Supports single, parallel, and chain modes over JSON mode output.
 */

import * as path from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import {
	CONFIG_DIR_NAME,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type AgentConfig, type AgentScope, discoverAgents } from "./agents.ts";
import {
	formatFailureStatus,
	getFinalOutput,
	getResultOutput,
	isFailedResult,
	renderSubagentCall,
	renderSubagentResult,
	type SingleResult,
	type SubagentDetails,
} from "./render.ts";
import {
	createResult,
	type DispatchDefaults,
	type OnUpdateCallback,
	type ResolvedAgent,
	type RunAgentOptions,
	resolveAgent,
	runSingleAgent,
	truncateModelOutput,
} from "./runner.ts";
import {
	MAX_CHAIN_STEPS,
	MAX_CHAIN_TASK_BYTES,
	MAX_PARALLEL_TASKS,
	mapWithConcurrencyLimit,
	resolveParallelConcurrency,
	truncateParallelOutput,
} from "./utils.ts";

const PARALLEL_TOTAL_BUDGET_BYTES = 48 * 1024;
const MIN_PARALLEL_TASK_BYTES = 4 * 1024;
const VALID_SCOPES = new Set<AgentScope>(["user", "project", "both"]);
const CONTROL_OR_ANSI_RE =
	/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))|[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

function sanitizePromptLine(text: string): string {
	return text.replace(CONTROL_OR_ANSI_RE, " ").replace(/\s+/g, " ").trim();
}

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

export default function (pi: ExtensionAPI, defaultRunOptions: RunAgentOptions = {}) {
	// Session cache of interactively approved project-local agents keyed by realPath -> content SHA-256.
	// Never rely on ctx.isProjectTrusted(), because Pi does not include .pi/agents/ in its trust triggers.
	const approvedProjectAgents = new Map<string, string>();
	const activePids = new Set<number>();
	let sessionAbort = new AbortController();

	pi.on("session_shutdown", () => {
		const prev = sessionAbort;
		sessionAbort = new AbortController();
		prev.abort();
		for (const pid of activePids) {
			try {
				if (process.platform !== "win32") process.kill(-pid, "SIGTERM");
				else process.kill(pid, "SIGTERM");
			} catch {
				/* process group already gone */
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
				return `- ${sanitizePromptLine(agent.name)}${shadowNote}: ${sanitizePromptLine(realPath)} (tools: ${sanitizePromptLine(toolsLabel)}; model: ${sanitizePromptLine(modelLabel)}; mcp: ${mcpLabel})`;
			})
			.join("\n");
		const approved = await ctx.ui.confirm(
			"Run project-local agents?",
			`Sources:\n${sources}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
			{ signal },
		);
		if (approved) {
			for (const entry of pending) approvedProjectAgents.set(entry.realPath, entry.digest);
		}
		return approved;
	}

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate tasks to specialized subagents with isolated context.",
			"Built-in agents: research (read-only codebase) and worker (scoped edits/tests), plus user reviewers in",
			`${path.join(getAgentDir(), "agents")} (fmind-review-*).`,
			"Modes: single (agent + task), parallel (tasks array), chain (sequential with {previous} placeholder).",
			`Default agent scope is "user". To include project-local agents in ${CONFIG_DIR_NAME}/agents, set agentScope: "both" (or "project").`,
		].join(" "),
		promptSnippet:
			"Delegate isolated tasks to subagents (built-in research/worker or fmind-review-* reviewers) in single, parallel, or chain mode",
		parameters: SubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const rawScope = params.agentScope ?? "user";
			const makeDetails =
				(mode: "single" | "parallel" | "chain", forceError = false) =>
				(results: SingleResult[]): SubagentDetails => ({
					mode,
					results,
					isError: forceError || results.some(isFailedResult),
				});
			if (typeof rawScope !== "string" || !VALID_SCOPES.has(rawScope as AgentScope)) {
				return {
					content: [
						{ type: "text", text: `Invalid agentScope: ${String(rawScope)}. Expected "user", "project", or "both".` },
					],
					details: makeDetails("single", true)([]),
					isError: true,
				};
			}
			const agentScope = rawScope as AgentScope;
			const currentSessionAbort = sessionAbort;
			const runSignal = signal ? AbortSignal.any([signal, currentSessionAbort.signal]) : currentSessionAbort.signal;
			const runOptions: RunAgentOptions = { ...defaultRunOptions, activePids };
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
				return {
					content: [
						{ type: "text", text: `Invalid parameters. Provide exactly one mode.\nAvailable agents: ${available}` },
					],
					details: makeDetails("single", true)([]),
					isError: true,
				};
			}

			const chainSteps: Array<{ agent: string; task: string; cwd?: string }> = params.chain ?? [];
			const parallelTasks: Array<{ agent: string; task: string; cwd?: string }> = params.tasks ?? [];
			if (chainSteps.length > MAX_CHAIN_STEPS) {
				return {
					content: [{ type: "text", text: `Too many chain steps (${chainSteps.length}). Max is ${MAX_CHAIN_STEPS}.` }],
					details: makeDetails("chain", true)([]),
					isError: true,
				};
			}
			if (parallelTasks.length > MAX_PARALLEL_TASKS) {
				return {
					content: [
						{
							type: "text",
							text: `Too many parallel tasks (${parallelTasks.length}). Max is ${MAX_PARALLEL_TASKS}.`,
						},
					],
					details: makeDetails("parallel", true)([]),
					isError: true,
				};
			}

			const resolvedChain = chainSteps.map((step) => resolveAgent(ctx.cwd, agentScope, step.agent, step.cwd));
			const resolvedTasks = parallelTasks.map((t) => resolveAgent(ctx.cwd, agentScope, t.agent, t.cwd));
			const resolvedSingle = params.agent ? resolveAgent(ctx.cwd, agentScope, params.agent, params.cwd) : undefined;

			const selected = hasChain ? resolvedChain : hasTasks ? resolvedTasks : resolvedSingle ? [resolvedSingle] : [];
			if (selected.some((r) => r.agent?.source === "project")) {
				const userAgentNames = new Set(discoverAgents(ctx.cwd, "user").agents.map((a) => a.name));
				if (!(await confirmProjectScopedAgents(ctx, selected, userAgentNames, runSignal))) {
					return {
						content: [{ type: "text", text: "Canceled: project-local agents not approved." }],
						details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single", true)([]),
						isError: true,
					};
				}
			}

			if (chainSteps.length > 0) {
				const results: SingleResult[] = [];
				let previousOutput = "";
				for (let i = 0; i < chainSteps.length; i++) {
					const step = chainSteps[i]!;
					const safePrevious = truncateParallelOutput(previousOutput);
					const expandedTask = step.task.replace(/\{previous\}/g, () => safePrevious);
					if (Buffer.byteLength(expandedTask, "utf8") > MAX_CHAIN_TASK_BYTES) {
						const failed = createResult(step.agent, step.task, "failed", {
							step: i + 1,
							errorMessage: `Chain step ${i + 1} expanded task exceeds ${MAX_CHAIN_TASK_BYTES} bytes.`,
						});
						results.push(failed);
						return {
							content: [
								{ type: "text", text: `Chain stopped at step ${i + 1} (${step.agent}): ${failed.errorMessage}` },
							],
							details: makeDetails("chain")(results),
							isError: true,
						};
					}
					const chainUpdate: OnUpdateCallback | undefined = onUpdate
						? (partial) => {
								const cur = partial.details?.results[0];
								if (cur) onUpdate({ content: partial.content, details: makeDetails("chain")([...results, cur]) });
							}
						: undefined;
					const result = await runSingleAgent(
						pi,
						dispatchDefaults,
						resolvedChain[i]!,
						step.agent,
						expandedTask,
						i + 1,
						runSignal,
						chainUpdate,
						makeDetails("chain"),
						runOptions,
					);
					results.push(result);
					if (isFailedResult(result)) {
						const msg = `Chain stopped at step ${i + 1} (${step.agent}): ${getResultOutput(result)}`;
						return {
							content: [{ type: "text", text: truncateModelOutput(msg) }],
							details: makeDetails("chain")(results),
							isError: true,
						};
					}
					previousOutput = getFinalOutput(result.messages);
				}
				const lastOut = getFinalOutput(results[results.length - 1]!.messages) || "(no output)";
				return {
					content: [{ type: "text", text: truncateModelOutput(lastOut) }],
					details: makeDetails("chain")(results),
				};
			}

			if (parallelTasks.length > 0) {
				const allResults: SingleResult[] = parallelTasks.map((t) => createResult(t.agent, t.task, "pending"));
				const emitParallelUpdate = () => {
					if (!onUpdate) return;
					const running = allResults.filter((r) => r.status === "running").length;
					const pending = allResults.filter((r) => r.status === "pending").length;
					const done = allResults.length - running - pending;
					onUpdate({
						content: [
							{
								type: "text",
								text: `Parallel: ${done}/${allResults.length} done, ${running} running, ${pending} pending...`,
							},
						],
						details: makeDetails("parallel")([...allResults]),
					});
				};
				const concurrency = resolveParallelConcurrency(ctx.model?.provider);
				const results = await mapWithConcurrencyLimit(parallelTasks, concurrency, async (t, index) => {
					const result = await runSingleAgent(
						pi,
						dispatchDefaults,
						resolvedTasks[index]!,
						t.agent,
						t.task,
						undefined,
						runSignal,
						(partial) => {
							if (partial.details?.results[0]) {
								allResults[index] = partial.details.results[0];
								emitParallelUpdate();
							}
						},
						makeDetails("parallel"),
						runOptions,
					);
					allResults[index] = result;
					emitParallelUpdate();
					return result;
				});
				const successCount = results.filter((r) => !isFailedResult(r)).length;
				const perTaskBudget = Math.max(
					MIN_PARALLEL_TASK_BYTES,
					Math.floor(PARALLEL_TOTAL_BUDGET_BYTES / results.length),
				);
				const summaries = results.map((r) => {
					const status = isFailedResult(r) ? formatFailureStatus(r) : r.status;
					return `### [${r.agent}] ${status}\n\n${truncateParallelOutput(getResultOutput(r), perTaskBudget)}`;
				});
				const details = makeDetails("parallel")(results);
				return {
					content: [
						{
							type: "text",
							text: truncateModelOutput(
								`Parallel: ${successCount}/${results.length} succeeded\n\n${summaries.join("\n\n---\n\n")}`,
							),
						},
					],
					details,
					isError: details.isError ? true : undefined,
				};
			}

			const result = await runSingleAgent(
				pi,
				dispatchDefaults,
				resolvedSingle!,
				params.agent!,
				params.task!,
				undefined,
				runSignal,
				onUpdate,
				makeDetails("single"),
				runOptions,
			);
			const failed = isFailedResult(result);
			const text = failed
				? `Agent ${formatFailureStatus(result)}: ${getResultOutput(result)}`
				: getFinalOutput(result.messages) || "(no output)";
			return {
				content: [{ type: "text", text: truncateModelOutput(text) }],
				details: makeDetails("single")([result]),
				isError: failed ? true : undefined,
			};
		},

		renderCall(args, theme, _context) {
			return renderSubagentCall(args, theme);
		},

		renderResult(result, { expanded }, theme, context) {
			return renderSubagentResult(result, expanded, theme, context);
		},
	});
}
