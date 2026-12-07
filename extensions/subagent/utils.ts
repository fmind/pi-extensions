/**
 * Pure concurrency, timeout, and UTF-8 output-cap helpers for Pi's `subagent` extension.
 */

export const MAX_PARALLEL_TASKS = 8;
export const MAX_CHAIN_STEPS = 8;
export const MAX_STDERR_BYTES = 16 * 1024;
export const MAX_CHAIN_TASK_BYTES = 64 * 1024;
export const DEFAULT_SUBAGENT_TIMEOUT_MS = 10 * 60 * 1000;
const MIN_SUBAGENT_TIMEOUT_MS = 1_000;
const MAX_SUBAGENT_TIMEOUT_MS = 60 * 60 * 1000;
const MAX_CONCURRENCY = 4;
const LOCAL_PROVIDERS = new Set(["llama.cpp", "vllm-mlx", "ollama", "lmstudio"]);
const PER_TASK_OUTPUT_CAP = 50 * 1024;

export function resolveParallelConcurrency(
	provider: string | undefined,
	envValue = process.env.PI_SUBAGENT_CONCURRENCY,
): number {
	const parsed = envValue ? Number.parseInt(envValue, 10) : Number.NaN;
	if (Number.isInteger(parsed) && parsed >= 1) {
		return Math.min(MAX_CONCURRENCY, parsed);
	}
	if (provider && LOCAL_PROVIDERS.has(provider.toLowerCase())) {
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
