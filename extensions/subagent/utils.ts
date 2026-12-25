/**
 * Pure concurrency, timeout, compaction, UTF-8 output-cap, and result helpers for Pi's `subagent` extension.
 */

import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead } from "@earendil-works/pi-coding-agent";
import { sliceSafe } from "../shared.ts";

export const MAX_PARALLEL_TASKS = 8;
export const MAX_CHAIN_STEPS = 8;
export const MAX_STDERR_BYTES = 16 * 1024;
export const MAX_CHAIN_TASK_BYTES = 64 * 1024;
export const MAX_STORED_MESSAGES = 200;

const DEFAULT_SUBAGENT_TIMEOUT_MS = 10 * 60 * 1000;
const MIN_SUBAGENT_TIMEOUT_MS = 1_000;
const MAX_SUBAGENT_TIMEOUT_MS = 60 * 60 * 1000;
const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = MAX_PARALLEL_TASKS;
const LOCAL_PROVIDERS = new Set(["llama.cpp", "vllm-mlx", "ollama", "lmstudio", "muse", "muse-inference"]);
const PER_TASK_OUTPUT_CAP = 50 * 1024;
const TRUNCATION_NOTICE_RESERVE = 256;
const STRICT_INT_RE = /^\d+$/;

const MAX_STORED_TEXT_BYTES = 64 * 1024;
const COMPACT_NOTICE_RESERVE = 128;
const PRIOR_TEXT_PREVIEW_BYTES = 512;
const MAX_TOOL_PREVIEW_CHARS = 120;
const MAX_STORED_RAW_ARGS_CHARS = 200;

export interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

export type ChildStatus = "pending" | "running" | "completed" | "failed" | "aborted";

export interface SingleResult {
	agent: string;
	agentSource: "user" | "project" | "unknown";
	task: string;
	status: ChildStatus;
	exitCode: number | null;
	messages: Message[];
	stderr: string;
	usage: UsageStats;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	terminationSignal?: NodeJS.Signals;
	timedOut?: boolean;
	step?: number;
}

export interface SubagentDetails {
	mode: "single" | "parallel" | "chain";
	results: SingleResult[];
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

function clipPreview(value: unknown, maxChars: number): string | undefined {
	return typeof value === "string" ? sliceSafe(value, maxChars) : undefined;
}

function compactToolCallArgs(toolName: string, args: unknown): Record<string, unknown> {
	const safeArgs = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
	switch (toolName) {
		case "bash": {
			const command = clipPreview(safeArgs.command, MAX_TOOL_PREVIEW_CHARS);
			return command !== undefined ? { command } : {};
		}
		case "read": {
			const out: Record<string, unknown> = {};
			const target = safeArgs.file_path ?? safeArgs.path;
			if (target !== undefined) out.path = target;
			if (safeArgs.offset !== undefined) out.offset = safeArgs.offset;
			if (safeArgs.limit !== undefined) out.limit = safeArgs.limit;
			return out;
		}
		case "write": {
			const out: Record<string, unknown> = {};
			const target = safeArgs.file_path ?? safeArgs.path;
			if (target !== undefined) out.path = target;
			if (typeof safeArgs.lineCount === "number") {
				out.lineCount = safeArgs.lineCount;
			} else {
				const content = typeof safeArgs.content === "string" ? safeArgs.content : "";
				out.lineCount = content ? content.split("\n").length : 0;
			}
			return out;
		}
		case "edit":
		case "ls": {
			const target = toolName === "edit" ? (safeArgs.file_path ?? safeArgs.path) : safeArgs.path;
			return target !== undefined ? { path: target } : {};
		}
		case "find":
		case "grep": {
			const out: Record<string, unknown> = {};
			if (safeArgs.pattern !== undefined) out.pattern = safeArgs.pattern;
			if (safeArgs.path !== undefined) out.path = safeArgs.path;
			return out;
		}
		default: {
			try {
				const json = JSON.stringify(safeArgs) ?? "";
				return json.length <= MAX_STORED_RAW_ARGS_CHARS
					? safeArgs
					: { _truncated: sliceSafe(json, MAX_TOOL_PREVIEW_CHARS) };
			} catch {
				return { _truncated: "{...}" };
			}
		}
	}
}

export function compactAssistantMessage(message: AssistantMessage, priorMessages: Message[]): AssistantMessage {
	const compactedContent: Array<Record<string, unknown>> = [];
	let hasText = false;
	for (const part of message.content) {
		if (!part || typeof part !== "object") continue;
		const record = part as Record<string, unknown>;
		if (record.type === "text" && typeof record.text === "string") {
			if (record.text.trim()) hasText = true;
			const rawBytes = Buffer.byteLength(record.text, "utf8");
			let text = record.text;
			if (rawBytes > MAX_STORED_TEXT_BYTES) {
				const clipped = truncateUtf8Bytes(record.text, MAX_STORED_TEXT_BYTES - COMPACT_NOTICE_RESERVE);
				text = `${clipped.text}\n\n[Output truncated in stored details: ${clipped.omitted} bytes omitted.]`;
			}
			compactedContent.push({ type: "text", text });
		} else if (record.type === "toolCall" && typeof record.name === "string") {
			compactedContent.push({
				type: "toolCall",
				name: record.name,
				arguments: compactToolCallArgs(record.name, record.arguments),
			});
		}
	}
	if (hasText) {
		for (const prior of priorMessages) {
			if (prior?.role !== "assistant" || !Array.isArray(prior.content)) continue;
			for (const part of prior.content) {
				if (part?.type === "text" && typeof part.text === "string") {
					part.text = truncateUtf8Bytes(part.text, PRIOR_TEXT_PREVIEW_BYTES).text;
				}
			}
		}
	}
	return { role: "assistant", content: compactedContent };
}

export function getFinalOutput(messages: Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
		const texts: string[] = [];
		for (const part of msg.content) {
			if (part?.type === "text" && typeof part.text === "string" && part.text.trim()) {
				texts.push(part.text);
			}
		}
		if (texts.length > 0) return texts.join("\n").trim();
	}
	return "";
}

export function isFailedResult(result: SingleResult): boolean {
	return result.status === "failed" || result.status === "aborted";
}

export function formatFailureStatus(result: SingleResult): string {
	if (result.status === "aborted") {
		return "aborted";
	}
	if (result.stopReason === "error" && result.exitCode === 0 && !result.terminationSignal && !result.timedOut) {
		return "error";
	}
	return result.status;
}

function getFailureEvidence(result: SingleResult): string {
	const evidence: string[] = [];
	const seen = new Set<string>();
	const add = (label: string, value: string | undefined) => {
		const text = value?.trim();
		if (!text || seen.has(text)) return;
		seen.add(text);
		evidence.push(`${label}: ${text}`);
	};
	add("Error", result.errorMessage);
	add("Signal", result.terminationSignal);
	add("stderr", result.stderr);
	add("Assistant output", getFinalOutput(result.messages));
	return evidence.join("\n\n") || "(no output)";
}

export function getFailureSummary(result: SingleResult): string {
	return (
		result.errorMessage?.trim() ||
		(result.terminationSignal ? `Terminated by signal ${result.terminationSignal}` : "") ||
		result.stderr.trim() ||
		getFinalOutput(result.messages) ||
		"(no output)"
	);
}

export function getResultOutput(result: SingleResult): string {
	return isFailedResult(result) ? getFailureEvidence(result) : getFinalOutput(result.messages) || "(no output)";
}

function isLoopbackBaseUrl(baseUrl: string | undefined): boolean {
	if (!baseUrl) return false;
	try {
		const host = new URL(baseUrl).hostname
			.toLowerCase()
			.replace(/^\[|\]$/g, "")
			.replace(/\.+$/, "");
		return (
			host === "localhost" ||
			host.endsWith(".localhost") ||
			host === "127.0.0.1" ||
			/^127\./.test(host) ||
			host === "::1" ||
			host === "::" ||
			host === "0.0.0.0" ||
			host === "::ffff:7f00:1"
		);
	} catch {
		return false;
	}
}

function isLocalProviderModel(modelSpec: string | undefined): boolean {
	if (!modelSpec) return false;
	const slash = modelSpec.indexOf("/");
	if (slash <= 0) return false;
	return LOCAL_PROVIDERS.has(modelSpec.slice(0, slash).toLowerCase());
}

function parseStrictPositiveInt(envValue: string | undefined): number | undefined {
	const trimmed = envValue?.trim();
	if (!trimmed || !STRICT_INT_RE.test(trimmed)) return undefined;
	const parsed = Number.parseInt(trimmed, 10);
	return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined;
}

export function resolveParallelConcurrency(
	provider: string | undefined,
	options?: { envValue?: string; baseUrl?: string; taskModels?: readonly (string | undefined)[] },
): number {
	const envValue = options && "envValue" in options ? options.envValue : process.env.PI_SUBAGENT_CONCURRENCY;
	const parsed = parseStrictPositiveInt(envValue);
	if (parsed !== undefined) {
		return Math.min(MAX_CONCURRENCY, parsed);
	}
	if (provider && LOCAL_PROVIDERS.has(provider.toLowerCase())) {
		return 1;
	}
	if (isLoopbackBaseUrl(options?.baseUrl) || options?.taskModels?.some((m) => isLocalProviderModel(m))) {
		return 1;
	}
	return DEFAULT_CONCURRENCY;
}

export function resolveSubagentTimeoutMs(envValue = process.env.PI_SUBAGENT_TIMEOUT_MS): number {
	const parsed = parseStrictPositiveInt(envValue);
	if (parsed !== undefined && parsed >= MIN_SUBAGENT_TIMEOUT_MS) {
		return Math.min(MAX_SUBAGENT_TIMEOUT_MS, parsed);
	}
	return DEFAULT_SUBAGENT_TIMEOUT_MS;
}

export function truncateUtf8Bytes(output: string, maxBytes: number): { text: string; omitted: number } {
	const byteLength = Buffer.byteLength(output, "utf8");
	if (byteLength <= maxBytes) return { text: output, omitted: 0 };
	let lo = 0;
	let hi = Math.min(output.length, maxBytes);
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (Buffer.byteLength(output.slice(0, mid), "utf8") <= maxBytes) {
			lo = mid;
		} else {
			hi = mid - 1;
		}
	}
	if (lo > 0) {
		const lastCode = output.charCodeAt(lo - 1);
		if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
			lo -= 1;
		}
	}
	const text = output.slice(0, lo);
	return { text, omitted: byteLength - Buffer.byteLength(text, "utf8") };
}

export function truncateParallelOutput(output: string, maxBytes = PER_TASK_OUTPUT_CAP): string {
	const { text, omitted } = truncateUtf8Bytes(output, maxBytes);
	if (omitted === 0) return text;
	return `${text}\n\n[Output truncated: ${omitted} bytes omitted. Stored details retain up to 64 KiB per text block.]`;
}

export function truncateChainPrevious(output: string, maxBytes = PER_TASK_OUTPUT_CAP): string {
	const { text, omitted } = truncateUtf8Bytes(output, maxBytes);
	if (omitted === 0) return text;
	return `${text}\n\n[Previous step output truncated: ${omitted} bytes omitted.]`;
}

export function truncateModelOutput(output: string): string {
	const initial = truncateHead(output);
	if (!initial.truncated) return output;
	const maxBodyBytes = DEFAULT_MAX_BYTES - TRUNCATION_NOTICE_RESERVE;
	const body = truncateHead(output, {
		maxLines: DEFAULT_MAX_LINES - 2,
		maxBytes: maxBodyBytes,
	});
	if (body.content) {
		const notice = `[Output truncated: ${initial.totalBytes - body.outputBytes} bytes omitted. Stored details retain up to 64 KiB per text block.]`;
		return `${body.content}\n\n${notice}`;
	}
	const { text, omitted } = truncateUtf8Bytes(output, maxBodyBytes);
	const notice = `[Output truncated: ${omitted} bytes omitted. Stored details retain up to 64 KiB per text block.]`;
	return text ? `${text}\n\n${notice}` : notice;
}

export async function mapWithConcurrencyLimit<TIn, TOut>(
	items: TIn[],
	concurrency: number,
	fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(concurrency, items.length));
	const results: TOut[] = new Array(items.length);
	let nextIndex = 0;
	const workers = new Array(limit).fill(null).map(async () => {
		while (true) {
			const current = nextIndex++;
			if (current >= items.length) return;
			results[current] = await fn(items[current]!, current);
		}
	});
	await Promise.all(workers);
	return results;
}
