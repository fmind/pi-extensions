/**
 * Pure Vertex AI ADC / Gemini API Google Search grounding runner for Pi's `web-search` extension.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type ExtensionAPI,
	type ExtensionContext,
	truncateHead,
} from "@earendil-works/pi-coding-agent";
import { sanitizeTerminalText, sliceSafe, toolError } from "../shared.ts";
import { raceWithAbort } from "./ssrf.ts";

const DEFAULT_MODEL = "gemini-3.8-flash";
const DEFAULT_SEARCH_TIMEOUT_MS = 30_000;
const MAX_SEARCH_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_SOURCES_BYTES = 16 * 1024;
const MAX_CITATION_TITLE_CHARS = 200;
const MAX_CITATION_URI_BYTES = 1024;
const TOKEN_TTL_MS = 45 * 60 * 1000;
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;
const LOCATION_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;

interface CachedValue<T> {
	value: T;
	expiresAtMono: number;
	expiresAtWall: number;
}

interface GroundingChunk {
	web?: { uri?: string; title?: string };
}

interface GenerateContentResponse {
	candidates?: Array<{
		content?: { parts?: Array<{ text?: string }> };
		groundingMetadata?: {
			webSearchQueries?: string[];
			groundingChunks?: GroundingChunk[];
		};
	}>;
	usageMetadata?: {
		promptTokenCount?: number;
		candidatesTokenCount?: number;
		cachedContentTokenCount?: number;
		totalTokenCount?: number;
	};
	error?: { message?: string };
}

export interface WebSearchStructuredContent {
	answer: string;
	sources: Array<{ title: string; uri: string }>;
	queries: string[];
	backend: string;
}

export interface WebSearchDetails {
	query?: string;
	queries?: string[];
	sourceCount?: number;
	backend?: string;
	error?: string;
	status?: number;
}

export interface WebSearchClientOptions {
	execFn?: ExtensionAPI["exec"];
	fetchFn?: typeof fetch;
	env?: NodeJS.ProcessEnv;
	nowMono?: () => number;
	nowWall?: () => number;
	adcPath?: string;
}

export function sanitizeDomainFilter(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	const firstToken =
		raw
			.trim()
			.replace(/^site:\s*/i, "")
			.split(/\s+/)[0] ?? "";
	if (!firstToken) return undefined;
	let candidate = firstToken;
	if (candidate.includes("://")) {
		try {
			const parsed = new URL(candidate);
			if (parsed.username || parsed.password) return undefined;
			candidate = parsed.hostname;
		} catch {
			return undefined;
		}
	} else if (candidate.includes("/")) {
		try {
			const parsed = new URL(`https://${candidate}`);
			if (parsed.username || parsed.password) return undefined;
			candidate = parsed.hostname;
		} catch {
			return undefined;
		}
	}
	candidate = candidate.replace(/\.+$/, "");
	return DOMAIN_RE.test(candidate) ? candidate.toLowerCase() : undefined;
}

function sanitizeCitation(title: string | undefined, rawUri: string): { title: string; uri: string } | null {
	let parsed: URL;
	try {
		parsed = new URL(rawUri);
	} catch {
		return null;
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
	const safeUri = parsed.toString().replace(/\(/g, "%28").replace(/\)/g, "%29");
	if (Buffer.byteLength(safeUri, "utf8") > MAX_CITATION_URI_BYTES) return null;
	const safeTitle = sliceSafe(sanitizeTerminalText(title || safeUri, true), MAX_CITATION_TITLE_CHARS)
		.replace(/\\/g, "\\\\")
		.replace(/\[/g, "\\[")
		.replace(/\]/g, "\\]");
	return { title: safeTitle || safeUri, uri: safeUri };
}

export function readAdcQuotaProject(adcPath?: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
	const resolved =
		adcPath ||
		env.GOOGLE_APPLICATION_CREDENTIALS ||
		path.join(os.homedir(), ".config", "gcloud", "application_default_credentials.json");
	try {
		const parsed = JSON.parse(fs.readFileSync(resolved, "utf8")) as { quota_project_id?: unknown };
		if (typeof parsed.quota_project_id === "string" && parsed.quota_project_id.trim()) {
			return parsed.quota_project_id.trim();
		}
	} catch {
		/* ADC file absent or unreadable */
	}
	return undefined;
}

export function resolveVertexEndpoint(project: string, location: string, model: string): string {
	const trimmedLocation = location.trim().toLowerCase();
	if (!LOCATION_RE.test(trimmedLocation)) {
		throw new Error(`Invalid GOOGLE_CLOUD_LOCATION: ${sanitizeTerminalText(location, true)}`);
	}
	const host =
		trimmedLocation === "global"
			? "https://aiplatform.googleapis.com"
			: `https://${encodeURIComponent(trimmedLocation)}-aiplatform.googleapis.com`;
	return `${host}/v1/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(trimmedLocation)}/publishers/google/models/${encodeURIComponent(model)}:generateContent`;
}

function toNonNegInt(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function computeTokenCost(tokens: number, ratePerMillion: unknown): number {
	if (!Number.isFinite(tokens) || tokens <= 0) return 0;
	if (typeof ratePerMillion !== "number" || !Number.isFinite(ratePerMillion) || ratePerMillion <= 0) return 0;
	const cost = (tokens * ratePerMillion) / 1_000_000;
	return Number.isFinite(cost) ? cost : 0;
}

function truncateAnswerBytes(output: string, maxBytes: number): { text: string; omitted: number } {
	const byteLength = Buffer.byteLength(output, "utf8");
	if (byteLength <= maxBytes) return { text: output, omitted: 0 };
	let lo = 0;
	let hi = Math.min(output.length, maxBytes);
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if (Buffer.byteLength(output.slice(0, mid), "utf8") <= maxBytes) lo = mid;
		else hi = mid - 1;
	}
	if (lo > 0) {
		const lastCode = output.charCodeAt(lo - 1);
		if (lastCode >= 0xd800 && lastCode <= 0xdbff) lo -= 1;
	}
	const text = output.slice(0, lo);
	return { text, omitted: byteLength - Buffer.byteLength(text, "utf8") };
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
	const body = (response as { body?: { getReader?: () => ReadableStreamDefaultReader<Uint8Array> } | null }).body;
	if (body && typeof body.getReader === "function") {
		const reader = body.getReader();
		const chunks: Uint8Array[] = [];
		let total = 0;
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (!value || value.byteLength === 0) continue;
				total += value.byteLength;
				if (total > maxBytes) {
					await reader.cancel().catch(() => {});
					throw new Error(`web_search response exceeded ${maxBytes} bytes`);
				}
				chunks.push(value);
			}
		} finally {
			reader.releaseLock();
		}
		return Buffer.concat(chunks, total).toString("utf-8");
	}
	const text = await response.text();
	if (Buffer.byteLength(text, "utf8") > maxBytes) {
		throw new Error(`web_search response exceeded ${maxBytes} bytes`);
	}
	return text;
}

export function createWebSearchRunner(pi: ExtensionAPI, options: WebSearchClientOptions = {}) {
	const execFn: ExtensionAPI["exec"] = options.execFn ?? ((cmd, args, opts) => pi.exec(cmd, args, opts));
	const fetchFn: typeof fetch = options.fetchFn ?? fetch;
	const env = options.env ?? process.env;
	const nowMono = options.nowMono ?? (() => performance.now());
	const nowWall = options.nowWall ?? (() => Date.now());

	let cachedToken: CachedValue<string> | undefined;
	let cachedProject: CachedValue<string> | undefined;
	let inFlightToken: Promise<string> | undefined;
	let inFlightProject: Promise<string | undefined> | undefined;

	function isCacheFresh<T>(entry: CachedValue<T> | undefined): entry is CachedValue<T> {
		return Boolean(entry && nowMono() < entry.expiresAtMono && nowWall() < entry.expiresAtWall);
	}

	function makeCache<T>(value: T, ttlMs: number): CachedValue<T> {
		return { value, expiresAtMono: nowMono() + ttlMs, expiresAtWall: nowWall() + ttlMs };
	}

	async function resolveAdcProject(
		adcQuotaProject: string | undefined,
		signal?: AbortSignal,
	): Promise<string | undefined> {
		const envProject = env.GOOGLE_CLOUD_PROJECT;
		if (envProject?.trim()) return envProject.trim();
		if (adcQuotaProject) return adcQuotaProject;
		if (isCacheFresh(cachedProject)) {
			return cachedProject.value;
		}
		if (!inFlightProject) {
			inFlightProject = (async () => {
				try {
					const res = await execFn("gcloud", ["config", "get-value", "project"], { timeout: 5_000 });
					if (res.code !== 0) return undefined;
					const val = res.stdout.trim();
					const project = val && val !== "(unset)" ? val : undefined;
					if (project) cachedProject = makeCache(project, TOKEN_TTL_MS);
					return project;
				} catch {
					return undefined;
				} finally {
					inFlightProject = undefined;
				}
			})();
		}
		try {
			return await raceWithAbort(inFlightProject, signal);
		} catch {
			return undefined;
		}
	}

	async function getAdcToken(signal?: AbortSignal): Promise<{ token: string; fromCache: boolean }> {
		if (isCacheFresh(cachedToken)) {
			return { token: cachedToken.value, fromCache: true };
		}
		if (!inFlightToken) {
			const pending = (async () => {
				try {
					const res = await execFn("gcloud", ["auth", "application-default", "print-access-token"], {
						timeout: 10_000,
					});
					const token = res.stdout.trim();
					if (res.code !== 0 || !token) {
						throw new Error(res.stderr.trim() || "Failed to obtain Google ADC token via gcloud");
					}
					cachedToken = makeCache(token, TOKEN_TTL_MS);
					return token;
				} finally {
					inFlightToken = undefined;
				}
			})();
			// Prevent unhandledRejection if every caller aborts before the shared gcloud call settles.
			pending.catch(() => {});
			inFlightToken = pending;
		}
		const token = await raceWithAbort(inFlightToken, signal);
		return { token, fromCache: false };
	}

	return {
		async execute(
			params: { query: string; domain?: string },
			signal?: AbortSignal,
			ctx?: ExtensionContext,
		): Promise<AgentToolResult<WebSearchDetails>> {
			if (signal?.aborted) {
				return toolError<WebSearchDetails>("web_search aborted", { error: "aborted" });
			}
			if (!params.query?.trim()) {
				return toolError<WebSearchDetails>("web_search query must not be empty.", { error: "invalid_query" });
			}
			const safeDomain = sanitizeDomainFilter(params.domain);
			const prompt = safeDomain
				? `Answer concisely with citations, prioritizing site:${safeDomain}: ${params.query}`
				: `Answer concisely with citations: ${params.query}`;
			const adcQuotaProject = readAdcQuotaProject(options.adcPath, env);
			const project = await resolveAdcProject(adcQuotaProject, signal);
			if (signal?.aborted) {
				return toolError<WebSearchDetails>("web_search aborted", { error: "aborted" });
			}
			const location = (env.GOOGLE_CLOUD_LOCATION || "global").trim().toLowerCase();
			const model = env.PI_WEB_SEARCH_MODEL?.trim() || DEFAULT_MODEL;
			let apiKey = env.GEMINI_API_KEY?.trim();

			const resolveFallbackApiKey = async (): Promise<string | undefined> => {
				if (apiKey) return apiKey;
				if (!ctx?.modelRegistry?.getProviderAuth) return undefined;
				const authResult = await raceWithAbort(ctx.modelRegistry.getProviderAuth("google"), signal);
				apiKey = authResult?.auth?.apiKey?.trim();
				return apiKey || undefined;
			};

			let url: string | undefined;
			let usingVertex = false;
			let tokenFromCache = false;
			let tokenUsed: string | undefined;
			const headers: Record<string, string> = { "Content-Type": "application/json" };

			if (project) {
				if (!LOCATION_RE.test(location)) {
					return toolError<WebSearchDetails>(`Invalid GOOGLE_CLOUD_LOCATION: ${sanitizeTerminalText(location, true)}`, {
						error: "invalid_location",
					});
				}
				try {
					const tokenResult = await getAdcToken(signal);
					tokenFromCache = tokenResult.fromCache;
					tokenUsed = tokenResult.token;
					url = resolveVertexEndpoint(project, location, model);
					headers.Authorization = `Bearer ${tokenResult.token}`;
					const quotaProject = env.GOOGLE_CLOUD_QUOTA_PROJECT?.trim() || adcQuotaProject;
					if (quotaProject) {
						headers["x-goog-user-project"] = quotaProject;
					}
					usingVertex = true;
				} catch (error) {
					if (signal?.aborted) {
						return toolError<WebSearchDetails>("web_search aborted", { error: "aborted" });
					}
					try {
						await resolveFallbackApiKey();
					} catch {
						if (signal?.aborted) {
							return toolError<WebSearchDetails>("web_search aborted", { error: "aborted" });
						}
					}
					if (!apiKey) {
						const msg = error instanceof Error ? error.message : String(error);
						return toolError<WebSearchDetails>(`web_search authentication failed: ${sanitizeTerminalText(msg, true)}`, {
							error: "auth_failed",
						});
					}
				}
			}

			if (!url && !apiKey) {
				try {
					await resolveFallbackApiKey();
				} catch {
					if (signal?.aborted) {
						return toolError<WebSearchDetails>("web_search aborted", { error: "aborted" });
					}
				}
			}

			if (!url && apiKey) {
				url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
				headers["x-goog-api-key"] = apiKey;
			}

			if (!url) {
				return toolError<WebSearchDetails>(
					"web_search requires Google ADC with a configured GCP project (`gcloud auth application-default login` + `gcloud config set project` or `GOOGLE_CLOUD_PROJECT`) or `GEMINI_API_KEY`.",
					{ error: "missing_credentials" },
				);
			}

			const timeoutSignal = AbortSignal.timeout(DEFAULT_SEARCH_TIMEOUT_MS);
			const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
			const requestBody = JSON.stringify({
				contents: [{ role: "user", parts: [{ text: prompt }] }],
				tools: [{ googleSearch: {} }],
			});

			const sendRequest = async (): Promise<{ response: Response; rawBody: string }> => {
				const res = await fetchFn(url!, {
					method: "POST",
					headers,
					signal: combinedSignal,
					redirect: "error",
					body: requestBody,
				});
				const text = await readBoundedResponseText(res, MAX_SEARCH_RESPONSE_BYTES);
				return { response: res, rawBody: text };
			};

			let response: Response;
			let rawBody: string;
			try {
				({ response, rawBody } = await sendRequest());
				if (response.status === 401 && usingVertex && tokenFromCache) {
					if (tokenUsed && cachedToken?.value === tokenUsed) cachedToken = undefined;
					const refreshed = await getAdcToken(combinedSignal);
					if (combinedSignal.aborted) {
						return toolError<WebSearchDetails>("web_search aborted", { error: "aborted" });
					}
					tokenUsed = refreshed.token;
					headers.Authorization = `Bearer ${refreshed.token}`;
					({ response, rawBody } = await sendRequest());
				}
			} catch (error) {
				if (signal?.aborted) {
					return toolError<WebSearchDetails>("web_search aborted", { error: "aborted" });
				}
				const msg = error instanceof Error ? error.message : String(error);
				return toolError<WebSearchDetails>(`web_search request failed: ${sanitizeTerminalText(msg, true)}`, {
					error: "request_failed",
				});
			}
			let payload: GenerateContentResponse | undefined;
			try {
				payload = rawBody ? (JSON.parse(rawBody) as GenerateContentResponse) : undefined;
			} catch {
				payload = undefined;
			}
			if (!response.ok) {
				if (response.status === 401 && tokenUsed && cachedToken?.value === tokenUsed) cachedToken = undefined;
				const fallback = sliceSafe(rawBody.trim(), 200);
				const msg = sanitizeTerminalText(payload?.error?.message || fallback || `HTTP ${response.status}`, true);
				return toolError<WebSearchDetails>(`web_search failed (${response.status}): ${msg}`, {
					status: response.status,
				});
			}
			if (!payload) {
				return toolError<WebSearchDetails>(`web_search failed: invalid JSON response (HTTP ${response.status})`, {
					status: response.status,
				});
			}

			const candidate = payload.candidates?.[0];
			const rawAnswer =
				candidate?.content?.parts
					?.map((part) => part.text ?? "")
					.filter(Boolean)
					.join("\n")
					.trim() || "(no grounded answer returned)";
			const answer = sanitizeTerminalText(rawAnswer) || "(no grounded answer returned)";

			const sources: Array<{ title: string; uri: string }> = [];
			const seen = new Set<string>();
			for (const chunk of candidate?.groundingMetadata?.groundingChunks ?? []) {
				const rawUri = chunk.web?.uri;
				if (!rawUri) continue;
				const citation = sanitizeCitation(chunk.web?.title, rawUri);
				if (!citation || seen.has(citation.uri)) continue;
				seen.add(citation.uri);
				sources.push(citation);
			}

			const queries = candidate?.groundingMetadata?.webSearchQueries ?? [];
			const visibleSources: Array<{ title: string; uri: string }> = [];
			let sourcesBytes = Buffer.byteLength("\n\nSources:", "utf8");
			for (const src of sources.slice(0, 10)) {
				const lineBytes = Buffer.byteLength(`\n- [${src.title}](${src.uri})`, "utf8");
				if (sourcesBytes + lineBytes > MAX_SOURCES_BYTES) break;
				visibleSources.push(src);
				sourcesBytes += lineBytes;
			}
			const sourcesBlock =
				visibleSources.length > 0
					? ["", "", "Sources:", ...visibleSources.map((src) => `- [${src.title}](${src.uri})`)].join("\n")
					: "";
			const fullText = `${answer}${sourcesBlock}`;
			let boundedAnswer = answer;
			let finalText = fullText;
			if (truncateHead(fullText).truncated) {
				const sourcesLines = sourcesBlock ? sourcesBlock.split("\n").length - 1 : 0;
				const actualSourcesBytes = Buffer.byteLength(sourcesBlock, "utf8");
				const maxAnswerBytes = Math.max(256, DEFAULT_MAX_BYTES - actualSourcesBytes - 160);
				const maxAnswerLines = Math.max(10, DEFAULT_MAX_LINES - sourcesLines - 3);
				const head = truncateHead(answer, { maxBytes: maxAnswerBytes, maxLines: maxAnswerLines });
				if (head.truncated) {
					if (head.content) {
						const omitted = Math.max(0, Buffer.byteLength(answer, "utf8") - head.outputBytes);
						boundedAnswer = `${head.content}\n\n[Output truncated: ${omitted} bytes omitted.]`;
					} else {
						const clipped = truncateAnswerBytes(answer, maxAnswerBytes);
						boundedAnswer =
							clipped.omitted > 0
								? `${clipped.text}\n\n[Output truncated: ${clipped.omitted} bytes omitted.]`
								: clipped.text;
					}
					finalText = `${boundedAnswer}${sourcesBlock}`;
				}
			}

			const usage = payload.usageMetadata;
			if (usage) {
				const rawPromptTokens = toNonNegInt(usage.promptTokenCount);
				const cacheRead = toNonNegInt(usage.cachedContentTokenCount);
				const input = Math.max(0, rawPromptTokens - cacheRead);
				const output = toNonNegInt(usage.candidatesTokenCount);
				const totalTokens = toNonNegInt(usage.totalTokenCount) || rawPromptTokens + output;
				if (totalTokens > 0) {
					const provider = usingVertex ? "google-vertex" : "google";
					const catalogCost = ctx?.modelRegistry?.find?.(provider, model)?.cost;
					const inputCost = computeTokenCost(input, catalogCost?.input);
					const outputCost = computeTokenCost(output, catalogCost?.output);
					const cacheReadCost = computeTokenCost(cacheRead, catalogCost?.cacheRead);
					try {
						pi.appendUsage({
							kind: "web_search",
							provider,
							model,
							usage: {
								input,
								output,
								cacheRead,
								cacheWrite: 0,
								totalTokens,
								cost: {
									input: inputCost,
									output: outputCost,
									cacheRead: cacheReadCost,
									cacheWrite: 0,
									total: inputCost + outputCost + cacheReadCost,
								},
							},
							note: sliceSafe(sanitizeTerminalText(params.query, true), 80),
						});
					} catch {
						/* ignore stale ExtensionAPI after session replacement/shutdown */
					}
				}
			}

			const backend = usingVertex ? `vertex:${location}/${model}` : `gemini:${model}`;
			const structured: WebSearchStructuredContent = {
				answer: boundedAnswer,
				sources: visibleSources,
				queries,
				backend,
			};
			return {
				content: [{ type: "text", text: finalText }],
				details: {
					query: params.query,
					queries,
					sourceCount: sources.length,
					backend,
				},
				structuredContent: structured,
			};
		},
	};
}
