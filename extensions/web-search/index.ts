/**
 * Official Google Search grounding tool for Pi via Vertex AI ADC (or GEMINI_API_KEY).
 *
 * Uses documented Vertex AI (`aiplatform.googleapis.com`) or Gemini Developer API
 * (`generativelanguage.googleapis.com`) endpoints only, with zero third-party deps.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionTheme, ToolRenderContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { formatExpandHint, sanitizeTerminalText } from "../shared.ts";
import { DEFAULT_FETCH_TIMEOUT_MS, executeWebFetch } from "./fetch.ts";

const DEFAULT_MODEL = "gemini-3.8-flash";
const TOKEN_TTL_MS = 45 * 60 * 1000;
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;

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

function isCacheFresh<T>(entry: CachedValue<T> | undefined): entry is CachedValue<T> {
	return Boolean(entry && performance.now() < entry.expiresAtMono && Date.now() < entry.expiresAtWall);
}

function makeCache<T>(value: T, ttlMs: number): CachedValue<T> {
	return { value, expiresAtMono: performance.now() + ttlMs, expiresAtWall: Date.now() + ttlMs };
}

function sanitizeDomainFilter(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	const firstToken =
		raw
			.trim()
			.replace(/^site:/i, "")
			.split(/\s+/)[0] ?? "";
	let candidate = firstToken;
	if (candidate.includes("://")) {
		try {
			candidate = new URL(candidate).hostname;
		} catch {
			return undefined;
		}
	}
	candidate = candidate.replace(/\.+$/, "");
	return DOMAIN_RE.test(candidate) ? candidate.toLowerCase() : undefined;
}

function searchError(text: string, details: Record<string, unknown>) {
	return {
		content: [{ type: "text" as const, text }],
		details: { ...details, isError: true },
		isError: true,
	};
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
	const safeTitle = sanitizeTerminalText(title || safeUri, true)
		.replace(/\\/g, "\\\\")
		.replace(/\[/g, "\\[")
		.replace(/\]/g, "\\]");
	return { title: safeTitle || safeUri, uri: safeUri };
}

function renderWebToolResult(
	summary: string,
	failed: boolean,
	result: { content: Array<{ type: string; text?: string }> },
	expanded: boolean,
	theme: ExtensionTheme,
	context: ToolRenderContext | undefined,
): Text {
	const text = result.content[0]?.type === "text" ? sanitizeTerminalText(result.content[0].text ?? "") : "";
	if (expanded) {
		return new Text(text ? `${summary}\n${text}` : summary, 0, 0);
	}
	if (failed && text) {
		const firstLine = text.split("\n")[0]?.trim() ?? "";
		const preview = firstLine.length > 120 ? `${firstLine.slice(0, 120)}...` : firstLine;
		const multiline = text.includes("\n") || firstLine.length > 120;
		const hint = multiline ? `\n${theme.fg("muted", formatExpandHint(context))}` : "";
		return new Text(`${summary}\n${theme.fg("error", preview)}${hint}`, 0, 0);
	}
	return new Text(`${summary} ${theme.fg("muted", formatExpandHint(context))}`, 0, 0);
}

export function readAdcQuotaProject(adcPath?: string): string | undefined {
	const resolved =
		adcPath ||
		process.env.GOOGLE_APPLICATION_CREDENTIALS ||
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

export default function (pi: ExtensionAPI) {
	let cachedToken: CachedValue<string> | undefined;
	let cachedProject: CachedValue<string> | undefined;

	async function resolveAdcProject(
		adcQuotaProject: string | undefined,
		signal?: AbortSignal,
	): Promise<string | undefined> {
		const envProject =
			process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT || process.env.ANTIGRAVITY_CLOUD_PROJECT;
		if (envProject?.trim()) return envProject.trim();
		if (adcQuotaProject) return adcQuotaProject;
		if (isCacheFresh(cachedProject)) {
			return cachedProject.value;
		}
		try {
			const res = await pi.exec("gcloud", ["config", "get-value", "project"], { signal, timeout: 5_000 });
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
		const res = await pi.exec("gcloud", ["auth", "application-default", "print-access-token"], {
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

	function resolveVertexEndpoint(project: string, location: string, model: string): string {
		const host =
			location === "global"
				? "https://aiplatform.googleapis.com"
				: `https://${encodeURIComponent(location)}-aiplatform.googleapis.com`;
		return `${host}/v1/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(location)}/publishers/google/models/${encodeURIComponent(model)}:generateContent`;
	}

	pi.registerTool({
		name: "web_search",
		label: "Web Search",
		description:
			"Search the live web using Google Search grounding via Vertex AI (ADC) or Gemini API and return a concise answer with source URLs.",
		promptSnippet: "Search the live web for up-to-date docs, releases, or facts with citations",
		parameters: Type.Object({
			query: Type.String({ description: "Search query or focused question" }),
			domain: Type.Optional(Type.String({ description: "Optional domain to prioritize (e.g., docs.python.org)" })),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, _ctx) {
			if (signal?.aborted) {
				return searchError("web_search aborted", { error: "aborted" });
			}
			const safeDomain = sanitizeDomainFilter(params.domain);
			const prompt = safeDomain
				? `Answer concisely with citations, prioritizing site:${safeDomain}: ${params.query}`
				: `Answer concisely with citations: ${params.query}`;
			const adcQuotaProject = readAdcQuotaProject();
			const project = await resolveAdcProject(adcQuotaProject, signal);
			if (signal?.aborted) {
				return searchError("web_search aborted", { error: "aborted" });
			}
			const location = process.env.GOOGLE_CLOUD_LOCATION || "global";
			const model = process.env.PI_WEB_SEARCH_MODEL || DEFAULT_MODEL;
			const apiKey = process.env.GEMINI_API_KEY?.trim();

			let url: string | undefined;
			let usingVertex = false;
			const headers: Record<string, string> = { "Content-Type": "application/json" };

			if (project) {
				try {
					const token = await getAdcToken(signal);
					url = resolveVertexEndpoint(project, location, model);
					headers.Authorization = `Bearer ${token}`;
					const quotaProject = process.env.GOOGLE_CLOUD_QUOTA_PROJECT || adcQuotaProject;
					if (quotaProject) {
						headers["x-goog-user-project"] = quotaProject;
					}
					usingVertex = true;
				} catch (error) {
					if (signal?.aborted) {
						return searchError("web_search aborted", { error: "aborted" });
					}
					if (!apiKey) {
						const msg = error instanceof Error ? error.message : String(error);
						return searchError(`web_search authentication failed: ${sanitizeTerminalText(msg, true)}`, {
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
				return searchError(
					"web_search requires Google ADC with a configured GCP project (`gcloud auth application-default login` + `gcloud config set project` or `GOOGLE_CLOUD_PROJECT`) or `GEMINI_API_KEY`.",
					{ error: "missing_credentials" },
				);
			}

			const timeoutSignal = AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS);
			const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

			let response: Response;
			let rawBody: string;
			try {
				response = await fetch(url, {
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
				return searchError(`web_search request failed: ${sanitizeTerminalText(msg, true)}`, {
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
				return searchError(`web_search failed (${response.status}): ${msg}`, { status: response.status });
			}
			if (!payload) {
				return searchError(`web_search failed: invalid JSON response (HTTP ${response.status})`, {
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
		renderCall(args, theme) {
			const safeArgs = args && typeof args === "object" ? args : {};
			const query = typeof safeArgs.query === "string" ? sanitizeTerminalText(safeArgs.query, true) : "";
			const domain = typeof safeArgs.domain === "string" ? sanitizeTerminalText(safeArgs.domain, true) : "";
			const label = query || "...";
			const q = domain ? `${label} (site:${domain})` : label;
			return new Text(theme.fg("toolTitle", theme.bold("web_search ")) + theme.fg("muted", q), 0, 0);
		},
		renderResult(result, { expanded }, theme, context) {
			const details = result.details as { sourceCount?: number; backend?: string } | undefined;
			const failed = Boolean(result.isError || details?.sourceCount === undefined);
			const summary = !failed
				? theme.fg(
						"muted",
						`${details!.sourceCount} sources · ${sanitizeTerminalText(details!.backend ?? "google", true)}`,
					)
				: theme.fg("error", "search failed");
			return renderWebToolResult(summary, failed, result, expanded, theme, context);
		},
	});

	pi.registerTool({
		name: "web_fetch",
		label: "Web Fetch",
		description:
			"Fetch a public HTTPS web page, documentation article, or raw text/JSON URL and return clean readable text (bounded to 24k chars).",
		promptSnippet: "Fetch and read a public HTTPS web page or documentation URL",
		parameters: Type.Object({
			url: Type.String({ description: "Public https:// URL to fetch" }),
			maxChars: Type.Optional(Type.Number({ description: "Maximum characters to return (default 16000, max 24000)" })),
		}),
		async execute(_toolCallId, params, signal) {
			return executeWebFetch(params.url, params.maxChars, signal);
		},
		renderCall(args, theme) {
			const rawUrl = args && typeof args === "object" && typeof args.url === "string" ? args.url : "";
			const url = sanitizeTerminalText(rawUrl, true) || "...";
			return new Text(theme.fg("toolTitle", theme.bold("web_fetch ")) + theme.fg("muted", url), 0, 0);
		},
		renderResult(result, { expanded }, theme, context) {
			const details = result.details as { chars?: number; truncated?: boolean } | undefined;
			const failed = Boolean(result.isError || details?.chars === undefined);
			const summary = !failed
				? theme.fg("muted", `${details!.chars} chars${details!.truncated ? " (truncated)" : ""}`)
				: theme.fg("error", "fetch failed");
			return renderWebToolResult(summary, failed, result, expanded, theme, context);
		},
	});
}
