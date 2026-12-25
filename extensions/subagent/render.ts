/**
 * Subagent TUI rendering and usage formatting.
 */

import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import {
	formatReadLineRange,
	getMarkdownTheme,
	type Theme,
	type ToolRenderContext,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { formatErrorPreview, formatExpandHint, sanitizeTerminalText, sliceSafe } from "../shared.ts";
import type { AgentScope } from "./agents.ts";
import {
	formatFailureStatus,
	getFailureSummary,
	getFinalOutput,
	isFailedResult,
	type SingleResult,
	type SubagentDetails,
	type UsageStats,
} from "./utils.ts";

const COLLAPSED_ITEM_COUNT = 10;
const COLLAPSED_MULTI_ITEM_COUNT = 5;

type DisplayItem = { type: "text"; text: string } | { type: "toolCall"; name: string; args: Record<string, any> };
type RenderTheme = Pick<Theme, "fg" | "bold">;

interface SubagentCallArgs {
	agent?: unknown;
	task?: unknown;
	tasks?: Array<{ agent?: unknown; task?: unknown; cwd?: unknown }>;
	chain?: Array<{ agent?: unknown; task?: unknown; cwd?: unknown }>;
	agentScope?: AgentScope;
}

function asString(value: unknown, fallback = ""): string {
	return typeof value === "string" && value.length > 0 ? value : fallback;
}

function safeLine(value: unknown, fallback = ""): string {
	return sanitizeTerminalText(asString(value), true) || fallback;
}

function renderText(lastComponent: unknown, text: string): Text {
	if (lastComponent instanceof Text && typeof lastComponent.setText === "function") {
		lastComponent.setText(text);
		return lastComponent;
	}
	return new Text(text, 0, 0);
}

function formatDuration(durationMs: number | undefined): string {
	if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) return "";
	if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
	return `${(durationMs / 1000).toFixed(1)}s`;
}

function appendDuration(usageStr: string, durationMs: number | undefined): string {
	const duration = formatDuration(durationMs);
	if (!duration) return usageStr;
	return usageStr ? `${usageStr} ${duration}` : duration;
}

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1000000).toFixed(1)}M`;
}

function formatUsageStats(
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost: number;
		contextTokens?: number;
		turns?: number;
	},
	model?: string,
): string {
	const parts: string[] = [];
	if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
	if (usage.input) parts.push(`↑${formatTokens(usage.input)}`);
	if (usage.output) parts.push(`↓${formatTokens(usage.output)}`);
	if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
	if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
	if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
	if (usage.contextTokens && usage.contextTokens > 0) parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
	if (model) parts.push(sanitizeTerminalText(model, true));
	return parts.join(" ");
}

export function formatToolCall(
	toolName: string,
	args: Record<string, unknown> | undefined,
	themeFg: (color: any, text: string) => string,
): string {
	const safeArgs = args && typeof args === "object" ? args : {};
	const shortenPath = (raw: unknown, fallback = "...") => {
		const clean = safeLine(raw, fallback);
		const home = os.homedir();
		return clean === home || clean.startsWith(home + path.sep) ? `~${clean.slice(home.length)}` : clean;
	};

	switch (toolName) {
		case "bash": {
			const command = safeLine(safeArgs.command, "...");
			const preview = command.length > 60 ? `${sliceSafe(command, 60)}...` : command;
			return themeFg("muted", "$ ") + themeFg("toolOutput", preview);
		}
		case "read": {
			const target = shortenPath(safeArgs.file_path ?? safeArgs.path);
			const lineRange = formatReadLineRange(safeArgs.offset, safeArgs.limit);
			let text = themeFg("accent", target);
			if (lineRange) text += themeFg("warning", lineRange);
			return themeFg("muted", "read ") + text;
		}
		case "write": {
			const target = shortenPath(safeArgs.file_path ?? safeArgs.path);
			const content = asString(safeArgs.content);
			const lines =
				typeof safeArgs.lineCount === "number" ? safeArgs.lineCount : content ? content.split("\n").length : 0;
			let text = themeFg("muted", "write ") + themeFg("accent", target);
			if (lines > 1) text += themeFg("dim", ` (${lines} lines)`);
			return text;
		}
		case "edit":
			return themeFg("muted", "edit ") + themeFg("accent", shortenPath(safeArgs.file_path ?? safeArgs.path));
		case "ls":
			return themeFg("muted", "ls ") + themeFg("accent", shortenPath(safeArgs.path, "."));
		case "find":
			return (
				themeFg("muted", "find ") +
				themeFg("accent", safeLine(safeArgs.pattern, "*")) +
				themeFg("dim", ` in ${shortenPath(safeArgs.path, ".")}`)
			);
		case "grep":
			return (
				themeFg("muted", "grep ") +
				themeFg("accent", `/${safeLine(safeArgs.pattern)}/`) +
				themeFg("dim", ` in ${shortenPath(safeArgs.path, ".")}`)
			);
		default: {
			let argsStr = "";
			if (typeof safeArgs._truncated === "string") {
				argsStr = sanitizeTerminalText(safeArgs._truncated, true);
			} else {
				try {
					argsStr = sanitizeTerminalText(JSON.stringify(safeArgs) ?? "", true);
				} catch {
					argsStr = "{...}";
				}
			}
			const preview = argsStr.length > 50 ? `${sliceSafe(argsStr, 50)}...` : argsStr;
			return themeFg("accent", sanitizeTerminalText(toolName, true)) + themeFg("dim", ` ${preview}`);
		}
	}
}

function getDisplayItems(messages: Message[]): DisplayItem[] {
	const items: DisplayItem[] = [];
	for (const msg of messages) {
		if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
		for (const part of msg.content) {
			if (part?.type === "text" && typeof part.text === "string") items.push({ type: "text", text: part.text });
			else if (part?.type === "toolCall" && typeof part.name === "string") {
				items.push({ type: "toolCall", name: part.name, args: part.arguments });
			}
		}
	}
	return items;
}

function aggregateUsage(results: SingleResult[]): UsageStats {
	const total: UsageStats = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 };
	for (const result of results) {
		total.input += result.usage.input;
		total.output += result.usage.output;
		total.cacheRead += result.usage.cacheRead;
		total.cacheWrite += result.usage.cacheWrite;
		total.cost += result.usage.cost;
		total.turns += result.usage.turns;
	}
	return total;
}

function resultIcon(child: SingleResult, theme: RenderTheme): string {
	if (child.status === "pending" || child.status === "running") return theme.fg("warning", "⏳");
	if (isFailedResult(child)) return theme.fg("error", "✗");
	return theme.fg("success", "✓");
}

function renderFallback(result: AgentToolResult<any>, theme: RenderTheme, context?: ToolRenderContext): Text {
	const first = result.content[0];
	const text = first?.type === "text" && typeof first.text === "string" ? sanitizeTerminalText(first.text) : "";
	const body = text || "(no output)";
	const isError = Boolean(context?.isError || result.isError);
	return renderText(context?.lastComponent, isError ? theme.fg("error", body) : body);
}

function renderDisplayItems(
	items: DisplayItem[],
	expanded: boolean,
	theme: RenderTheme,
	limit: number,
): { text: string; clipped: boolean } {
	const toShow = items.slice(-limit);
	const skipped = items.length > limit ? items.length - limit : 0;
	let clipped = skipped > 0;
	let text = skipped > 0 ? theme.fg("muted", `... ${skipped} earlier items\n`) : "";
	for (const item of toShow) {
		if (item.type === "text") {
			const clean = sanitizeTerminalText(item.text);
			const lines = clean.split("\n");
			if (!expanded && lines.length > 3) {
				clipped = true;
				text += `${theme.fg("toolOutput", lines.slice(0, 3).join("\n"))}\n${theme.fg("muted", "...")}\n`;
			} else {
				text += `${theme.fg("toolOutput", clean)}\n`;
			}
		} else {
			text += `${theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme))}\n`;
		}
	}
	return { text: text.trimEnd(), clipped };
}

function appendDiagnostics(container: Container, r: SingleResult, theme: RenderTheme): void {
	if (isFailedResult(r) && r.errorMessage) {
		container.addChild(new Text(theme.fg("error", `Error: ${sanitizeTerminalText(r.errorMessage)}`), 0, 0));
	}
	if (r.terminationSignal) {
		container.addChild(new Text(theme.fg("error", `Signal: ${sanitizeTerminalText(r.terminationSignal, true)}`), 0, 0));
	}
	if (r.stderr.trim()) {
		container.addChild(new Text(theme.fg("error", `stderr: ${sanitizeTerminalText(r.stderr.trim())}`), 0, 0));
	}
}

function appendToolCalls(container: Container, items: DisplayItem[], theme: RenderTheme): void {
	for (const item of items) {
		if (item.type === "toolCall") {
			container.addChild(
				new Text(theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)), 0, 0),
			);
		}
	}
}

function renderExpandedMulti(
	headerLine: string,
	results: SingleResult[],
	heading: (r: SingleResult) => string,
	theme: RenderTheme,
	durationMs?: number,
): Container {
	const mdTheme = getMarkdownTheme();
	const container = new Container();
	container.addChild(new Text(headerLine, 0, 0));

	for (const r of results) {
		const displayItems = getDisplayItems(r.messages);
		const finalOutput = sanitizeTerminalText(getFinalOutput(r.messages)).trim();
		container.addChild(new Spacer(1));
		container.addChild(new Text(heading(r), 0, 0));
		container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", sanitizeTerminalText(r.task)), 0, 0));
		appendDiagnostics(container, r, theme);
		appendToolCalls(container, displayItems, theme);
		if (finalOutput) {
			container.addChild(new Spacer(1));
			container.addChild(new Markdown(finalOutput, 0, 0, mdTheme));
		}
		const usageStr = formatUsageStats(r.usage, r.model);
		if (usageStr) container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
	}

	const totalUsage = appendDuration(formatUsageStats(aggregateUsage(results)), durationMs);
	if (totalUsage) {
		container.addChild(new Spacer(1));
		container.addChild(new Text(theme.fg("dim", `Total: ${totalUsage}`), 0, 0));
	}
	return container;
}

function renderCollapsedMulti(
	headerLine: string,
	results: SingleResult[],
	heading: (r: SingleResult) => string,
	options: { expanded: boolean; showUsage: boolean; expandHint?: string; lastComponent?: unknown; durationMs?: number },
	theme: RenderTheme,
): Text {
	let text = headerLine;
	for (const r of results) {
		const displayItems = getDisplayItems(r.messages);
		const failed = isFailedResult(r);
		text += `\n\n${heading(r)}`;
		if (displayItems.length > 0) {
			text += `\n${renderDisplayItems(displayItems, options.expanded, theme, COLLAPSED_MULTI_ITEM_COUNT).text}`;
			if (failed) text += `\n${theme.fg("error", formatErrorPreview(getFailureSummary(r)).preview)}`;
		} else {
			let summary = "(no output)";
			if (r.status === "pending") summary = "(pending...)";
			else if (r.status === "running") summary = "(running...)";
			else if (failed) summary = formatErrorPreview(getFailureSummary(r)).preview;
			text += `\n${theme.fg(failed ? "error" : "muted", summary)}`;
		}
	}
	if (options.showUsage) {
		const usageStr = appendDuration(formatUsageStats(aggregateUsage(results)), options.durationMs);
		if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
	}
	if (options.expandHint) text += `\n${theme.fg("muted", options.expandHint)}`;
	return renderText(options.lastComponent, text);
}

function renderCallPreviewList(
	modeLabel: string,
	items: Array<{ agent?: unknown; task?: unknown }>,
	scope: string,
	numbered: boolean,
	theme: RenderTheme,
	lastComponent?: unknown,
): Text {
	let text =
		theme.fg("toolTitle", theme.bold("subagent ")) + theme.fg("accent", modeLabel) + theme.fg("muted", ` [${scope}]`);
	for (let i = 0; i < Math.min(items.length, 3); i++) {
		const item = items[i];
		const rawTask = safeLine(item?.task);
		const cleanTask = numbered ? rawTask.replace(/\{previous\}/g, "").trim() : rawTask;
		const preview = cleanTask.length > 40 ? `${sliceSafe(cleanTask, 40)}...` : cleanTask;
		const prefix = numbered ? `${theme.fg("muted", `${i + 1}.`)} ` : "";
		text += `\n  ${prefix}${theme.fg("accent", safeLine(item?.agent, "..."))}${theme.fg("dim", ` ${preview}`)}`;
	}
	if (items.length > 3) text += `\n  ${theme.fg("muted", `... +${items.length - 3} more`)}`;
	return renderText(lastComponent, text);
}

export function renderSubagentCall(
	args: SubagentCallArgs | undefined,
	theme: RenderTheme,
	context?: ToolRenderContext,
): Text {
	const safeArgs = args && typeof args === "object" ? args : {};
	const scope = safeLine(safeArgs.agentScope, "user");
	if (Array.isArray(safeArgs.chain) && safeArgs.chain.length > 0) {
		return renderCallPreviewList(
			`chain (${safeArgs.chain.length} steps)`,
			safeArgs.chain,
			scope,
			true,
			theme,
			context?.lastComponent,
		);
	}
	if (Array.isArray(safeArgs.tasks) && safeArgs.tasks.length > 0) {
		return renderCallPreviewList(
			`parallel (${safeArgs.tasks.length} tasks)`,
			safeArgs.tasks,
			scope,
			false,
			theme,
			context?.lastComponent,
		);
	}
	const agentName = safeLine(safeArgs.agent, "...");
	const task = safeLine(safeArgs.task);
	const preview = task ? (task.length > 60 ? `${sliceSafe(task, 60)}...` : task) : "...";
	const header =
		theme.fg("toolTitle", theme.bold("subagent ")) + theme.fg("accent", agentName) + theme.fg("muted", ` [${scope}]`);
	return renderText(context?.lastComponent, `${header}\n  ${theme.fg("dim", preview)}`);
}

export function renderSubagentResult(
	result: AgentToolResult<any>,
	expanded: boolean,
	theme: RenderTheme,
	context?: ToolRenderContext,
): Text | Container {
	const details = result.details as SubagentDetails | undefined;
	if (!details || details.results.length === 0) return renderFallback(result, theme, context);

	const expandHint = formatExpandHint(context);

	if (details.mode === "single" && details.results.length === 1) {
		const r = details.results[0]!;
		const isError = isFailedResult(r);
		const isRunning = r.status === "pending" || r.status === "running";
		const icon = resultIcon(r, theme);
		const displayItems = getDisplayItems(r.messages);
		const finalOutput = sanitizeTerminalText(getFinalOutput(r.messages)).trim();
		const safeAgent = sanitizeTerminalText(r.agent, true);
		let header = `${icon} ${theme.fg("toolTitle", theme.bold(safeAgent))}${theme.fg("muted", ` (${r.agentSource})`)}`;
		if (isRunning) header += ` ${theme.fg("warning", `[${r.status}]`)}`;
		else if (isError) header += ` ${theme.fg("error", `[${formatFailureStatus(r)}]`)}`;

		if (expanded) {
			const container = new Container();
			container.addChild(new Text(header, 0, 0));
			appendDiagnostics(container, r, theme);
			container.addChild(new Spacer(1));
			container.addChild(new Text(theme.fg("muted", "─── Task ───"), 0, 0));
			container.addChild(new Text(theme.fg("dim", sanitizeTerminalText(r.task)), 0, 0));
			container.addChild(new Spacer(1));
			container.addChild(new Text(theme.fg("muted", "─── Output ───"), 0, 0));
			if (displayItems.length === 0 && !finalOutput) {
				container.addChild(new Text(theme.fg("muted", "(no output)"), 0, 0));
			} else {
				appendToolCalls(container, displayItems, theme);
				if (finalOutput) {
					container.addChild(new Spacer(1));
					container.addChild(new Markdown(finalOutput, 0, 0, getMarkdownTheme()));
				}
			}
			const usageStr = appendDuration(formatUsageStats(r.usage, r.model), isRunning ? undefined : context?.durationMs);
			if (usageStr) {
				container.addChild(new Spacer(1));
				container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
			}
			return container;
		}

		let text = header;
		let showExpandHint = false;
		if (isError) {
			const { preview, clipped } = formatErrorPreview(getFailureSummary(r));
			text += `\n${theme.fg("error", preview)}`;
			showExpandHint =
				clipped || displayItems.length > 0 || Boolean(r.stderr.trim() || r.errorMessage || r.terminationSignal);
		} else if (displayItems.length === 0) {
			const placeholder =
				r.status === "pending" ? "(pending...)" : r.status === "running" ? "(running...)" : "(no output)";
			text += `\n${theme.fg("muted", placeholder)}`;
		} else {
			const rendered = renderDisplayItems(displayItems, false, theme, COLLAPSED_ITEM_COUNT);
			text += `\n${rendered.text}`;
			showExpandHint = rendered.clipped;
		}
		if (showExpandHint) text += `\n${theme.fg("muted", expandHint)}`;
		const usageStr = appendDuration(formatUsageStats(r.usage, r.model), isRunning ? undefined : context?.durationMs);
		if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
		return renderText(context?.lastComponent, text);
	}

	if (details.mode === "chain") {
		const successCount = details.results.filter((r) => r.status === "completed").length;
		const hasActive = details.results.some((r) => r.status === "pending" || r.status === "running");
		let icon = theme.fg("error", "✗");
		if (hasActive) icon = theme.fg("warning", "⏳");
		else if (successCount === details.results.length) icon = theme.fg("success", "✓");
		const headerLine = `${icon} ${theme.fg("toolTitle", theme.bold("chain "))}${theme.fg("accent", `${successCount}/${details.results.length} steps`)}`;
		const heading = (r: SingleResult) =>
			`${theme.fg("muted", `─── Step ${r.step}: `) + theme.fg("accent", sanitizeTerminalText(r.agent, true))} ${resultIcon(r, theme)}`;

		if (expanded && !hasActive) {
			return renderExpandedMulti(headerLine, details.results, heading, theme, context?.durationMs);
		}
		return renderCollapsedMulti(
			headerLine,
			details.results,
			heading,
			{
				expanded,
				showUsage: !hasActive,
				expandHint: expanded ? undefined : expandHint,
				lastComponent: context?.lastComponent,
				durationMs: hasActive ? undefined : context?.durationMs,
			},
			theme,
		);
	}

	if (details.mode === "parallel") {
		const running = details.results.filter((r) => r.status === "running").length;
		const pending = details.results.filter((r) => r.status === "pending").length;
		const successCount = details.results.filter((r) => r.status === "completed").length;
		const failCount = details.results.filter(isFailedResult).length;
		const isRunning = running > 0 || pending > 0;
		let icon = theme.fg("success", "✓");
		if (isRunning) icon = theme.fg("warning", "⏳");
		else if (successCount === 0 && failCount > 0) icon = theme.fg("error", "✗");
		else if (failCount > 0) icon = theme.fg("warning", "◐");
		const status = isRunning
			? `${successCount + failCount}/${details.results.length} done, ${running} running, ${pending} pending`
			: `${successCount}/${details.results.length} tasks`;
		const headerLine = `${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`;
		const heading = (r: SingleResult) =>
			`${theme.fg("muted", "─── ") + theme.fg("accent", sanitizeTerminalText(r.agent, true))} ${resultIcon(r, theme)}`;

		if (expanded && !isRunning) {
			return renderExpandedMulti(headerLine, details.results, heading, theme, context?.durationMs);
		}
		return renderCollapsedMulti(
			headerLine,
			details.results,
			heading,
			{
				expanded,
				showUsage: !isRunning,
				expandHint: expanded ? undefined : expandHint,
				lastComponent: context?.lastComponent,
				durationMs: isRunning ? undefined : context?.durationMs,
			},
			theme,
		);
	}

	return renderFallback(result, theme, context);
}
