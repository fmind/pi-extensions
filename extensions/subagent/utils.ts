/**
 * Pure concurrency, timeout, UTF-8 output-cap, and result helpers for Pi's `subagent` extension.
 */

import type { Message } from "@earendil-works/pi-ai";

export const MAX_PARALLEL_TASKS = 8;
export const MAX_CHAIN_STEPS = 8;
export const MAX_STDERR_BYTES = 16 * 1024;
export const MAX_CHAIN_TASK_BYTES = 64 * 1024;
const DEFAULT_SUBAGENT_TIMEOUT_MS = 10 * 60 * 1000;
const MIN_SUBAGENT_TIMEOUT_MS = 1_000;
const MAX_SUBAGENT_TIMEOUT_MS = 60 * 60 * 1000;
const MAX_CONCURRENCY = 4;
const LOCAL_PROVIDERS = new Set(["llama.cpp", "vllm-mlx", "ollama", "lmstudio", "muse", "muse-inference"]);
const PER_TASK_OUTPUT_CAP = 50 * 1024;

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
	isError: boolean;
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

export function getFailureEvidence(result: SingleResult): string {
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

export function resolveParallelConcurrency(
	provider: string | undefined,
	envValue = process.env.PI_SUBAGENT_CONCURRENCY,
	options?: { baseUrl?: string; taskModels?: readonly (string | undefined)[] },
): number {
	const parsed = envValue ? Number.parseInt(envValue, 10) : Number.NaN;
	if (Number.isInteger(parsed) && parsed >= 1) {
		return Math.min(MAX_CONCURRENCY, parsed);
	}
	if (provider && LOCAL_PROVIDERS.has(provider.toLowerCase())) {
		return 1;
	}
	if (isLoopbackBaseUrl(options?.baseUrl) || options?.taskModels?.some((m) => isLocalProviderModel(m))) {
		return 1;
	}
	return MAX_CONCURRENCY;
}

export function resolveSubagentTimeoutMs(envValue = process.env.PI_SUBAGENT_TIMEOUT_MS): number {
	const parsed = envValue ? Number.parseInt(envValue, 10) : Number.NaN;
	if (Number.isInteger(parsed) && parsed >= MIN_SUBAGENT_TIMEOUT_MS) {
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
	return `${text}\n\n[Output truncated: ${omitted} bytes omitted. Full output preserved in tool details.]`;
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
