/**
 * Official Google Search grounding and SSRF-pinned HTTPS fetch tools for Pi.
 *
 * Uses documented Vertex AI (`aiplatform.googleapis.com`) or Gemini Developer API
 * (`generativelanguage.googleapis.com`) endpoints only, with zero third-party deps.
 */

import type { ExtensionAPI, ExtensionTheme, ToolAnnotations, ToolRenderContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { formatExpandHint, sanitizeTerminalText } from "../shared.ts";
import { executeWebFetch, type WebFetchDetails } from "./fetch.ts";
import {
	createWebSearchRunner,
	sanitizeDomainFilter,
	type WebSearchClientOptions,
	type WebSearchDetails,
} from "./search.ts";

const READ_ONLY_OPEN_WORLD: ToolAnnotations = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: true,
};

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

export default function (pi: ExtensionAPI, searchOptions: WebSearchClientOptions = {}) {
	const webSearch = createWebSearchRunner(pi, searchOptions);

	pi.registerTool({
		name: "web_search",
		label: "Web Search",
		description:
			"Search the live web using Google Search grounding via Vertex AI (ADC) or Gemini API and return a concise answer with source URLs.",
		promptSnippet: "Search the live web for up-to-date docs, releases, or facts with citations",
		annotations: READ_ONLY_OPEN_WORLD,
		parameters: Type.Object({
			query: Type.String({ description: "Search query or focused question" }),
			domain: Type.Optional(Type.String({ description: "Optional domain to prioritize (e.g., docs.python.org)" })),
		}),
		async execute(_toolCallId, params, signal) {
			return webSearch.execute(params, signal);
		},
		renderCall(args, theme) {
			const safeArgs = args && typeof args === "object" ? args : {};
			const query = typeof safeArgs.query === "string" ? sanitizeTerminalText(safeArgs.query, true) : "";
			const domain = typeof safeArgs.domain === "string" ? sanitizeDomainFilter(safeArgs.domain) : undefined;
			const label = query || "...";
			const q = domain ? `${label} (site:${domain})` : label;
			return new Text(theme.fg("toolTitle", theme.bold("web_search ")) + theme.fg("muted", q), 0, 0);
		},
		renderResult(result, { expanded }, theme, context) {
			const details = result.details as WebSearchDetails | undefined;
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
		annotations: READ_ONLY_OPEN_WORLD,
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
			const details = result.details as WebFetchDetails | undefined;
			const failed = Boolean(result.isError || details?.chars === undefined);
			const summary = !failed
				? theme.fg("muted", `${details!.chars} chars${details!.truncated ? " (truncated)" : ""}`)
				: theme.fg("error", "fetch failed");
			return renderWebToolResult(summary, failed, result, expanded, theme, context);
		},
	});
}
