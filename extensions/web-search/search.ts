/**
 * Pure Vertex AI ADC / Gemini API Google Search grounding runner for Pi's `web-search` extension.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { sanitizeTerminalText, toolError } from "../shared.ts";
import { DEFAULT_FETCH_TIMEOUT_MS } from "./fetch.ts";

const DEFAULT_MODEL = "gemini-3.8-flash";
const TOKEN_TTL_MS = 45 * 60 * 1000;
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;
const LOCATION_RE = /^[a-z0-9-]+$/i;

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

export function sanitizeCitation(title: string | undefined, rawUri: string): { title: string; uri: string } | null {
	let parsed: URL;
	try {
		parsed = new URL(rawUri);
	} catch {
		return null;
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
	const safeUri = parsed.toString().replace(/\(/g, "%28").replace(/\)/g, "%29");
	const safeTitle = sanitizeTerminalText(title || safeUri, true)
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

export function createWebSearchRunner(pi: ExtensionAPI, options: WebSearchClientOptions = {}) {
	const execFn: ExtensionAPI["exec"] = options.execFn ?? ((cmd, args, opts) => pi.exec(cmd, args, opts));
	const fetchFn: typeof fetch = options.fetchFn ?? fetch;
	const env = options.env ?? process.env;
	const nowMono = options.nowMono ?? (() => performance.now());
	const nowWall = options.nowWall ?? (() => Date.now());

	let cachedToken: CachedValue<string> | undefined;
	let cachedProject: CachedValue<string> | undefined;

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
		try {
			const res = await execFn("gcloud", ["config", "get-value", "project"], { signal, timeout: 5_000 });
			if (res.code !== 0) return undefined;
			const val = res.stdout.trim();
			const project = val && val !== "(unset)" ? val : undefined;
			if (project) cachedProject = makeCache(project, TOKEN_TTL_MS);
			return project;
		} catch {
			return undefined;
		}
	}

	async function getAdcToken(signal?: AbortSignal): Promise<string> {
		if (isCacheFresh(cachedToken)) {
			return cachedToken.value;
		}
		const res = await execFn("gcloud", ["auth", "application-default", "print-access-token"], {
			signal,
			timeout: 10_000,
		});
		const token = res.stdout.trim();
		if (res.code !== 0 || !token) {
			throw new Error(res.stderr.trim() || "Failed to obtain Google ADC token via gcloud");
		}
		cachedToken = makeCache(token, TOKEN_TTL_MS);
		return token;
	}

	return {
		async execute(
			params: { query: string; domain?: string },
			signal?: AbortSignal,
		): Promise<AgentToolResult<WebSearchDetails>> {
			if (signal?.aborted) {
				return toolError<WebSearchDetails>("web_search aborted", { error: "aborted" });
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
			const model = env.PI_WEB_SEARCH_MODEL || DEFAULT_MODEL;
			const apiKey = env.GEMINI_API_KEY?.trim();

			let url: string | undefined;
			let usingVertex = false;
			const headers: Record<string, string> = { "Content-Type": "application/json" };

			if (project) {
				if (!LOCATION_RE.test(location)) {
					return toolError<WebSearchDetails>(`Invalid GOOGLE_CLOUD_LOCATION: ${sanitizeTerminalText(location, true)}`, {
						error: "invalid_location",
					});
				}
				try {
					const token = await getAdcToken(signal);
					url = resolveVertexEndpoint(project, location, model);
					headers.Authorization = `Bearer ${token}`;
					const quotaProject = env.GOOGLE_CLOUD_QUOTA_PROJECT || adcQuotaProject;
					if (quotaProject) {
						headers["x-goog-user-project"] = quotaProject;
					}
					usingVertex = true;
				} catch (error) {
					if (signal?.aborted) {
						return toolError<WebSearchDetails>("web_search aborted", { error: "aborted" });
					}
					if (!apiKey) {
						const msg = error instanceof Error ? error.message : String(error);
						return toolError<WebSearchDetails>(`web_search authentication failed: ${sanitizeTerminalText(msg, true)}`, {
							error: "auth_failed",
						});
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

			const timeoutSignal = AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS);
			const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

			let response: Response;
			let rawBody: string;
			try {
				response = await fetchFn(url, {
					method: "POST",
					headers,
					signal: combinedSignal,
					body: JSON.stringify({
						contents: [{ role: "user", parts: [{ text: prompt }] }],
						tools: [{ googleSearch: {} }],
					}),
				});
				rawBody = await response.text();
			} catch (error) {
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
				if (response.status === 401) cachedToken = undefined;
				const fallback = rawBody.trim().slice(0, 200);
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
			const lines = [answer];
			if (sources.length > 0) {
				lines.push("", "Sources:");
				for (const src of sources.slice(0, 10)) {
					lines.push(`- [${src.title}](${src.uri})`);
				}
			}

			const usage = payload.usageMetadata;
			if (usage) {
				const input = usage.promptTokenCount ?? 0;
				const output = usage.candidatesTokenCount ?? 0;
				const cacheRead = usage.cachedContentTokenCount ?? 0;
				const totalTokens = usage.totalTokenCount ?? input + output;
				if (totalTokens > 0) {
					try {
						pi.appendUsage({
							kind: "web_search",
							provider: usingVertex ? "google-vertex" : "google",
							model,
							usage: {
								input,
								output,
								cacheRead,
								cacheWrite: 0,
								totalTokens,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
							note: params.query.slice(0, 80),
						});
					} catch {
						/* ignore stale ExtensionAPI after session replacement/shutdown */
					}
				}
			}

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: {
					query: params.query,
					queries,
					sourceCount: sources.length,
					backend: usingVertex ? `vertex:${location}/${model}` : `gemini:${model}`,
				},
			};
		},
	};
}
