/**
 * Official Google Search grounding and SSRF-pinned HTTPS fetch tools for Pi.
 *
 * Uses documented Vertex AI (`aiplatform.googleapis.com`) or Gemini Developer API
 * (`generativelanguage.googleapis.com`) endpoints only, with zero third-party deps.
 */

import type { ExtensionAPI, Theme, ToolAnnotations, ToolRenderContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { formatErrorPreview, formatExpandHint, sanitizeTerminalText } from "../shared.ts";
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

const WebSearchOutputSchema = Type.Object({
	answer: Type.String(),
	sources: Type.Array(Type.Object({ title: Type.String(), uri: Type.String() })),
	queries: Type.Array(Type.String()),
	backend: Type.String(),
});

const WebFetchOutputSchema = Type.Object({
	url: Type.String(),
	body: Type.String(),
	contentType: Type.String(),
	chars: Type.Number(),
	truncated: Type.Boolean(),
});

function renderText(lastComponent: unknown, text: string): Text {
	if (lastComponent instanceof Text && typeof lastComponent.setText === "function") {
		lastComponent.setText(text);
		return lastComponent;
	}
	return new Text(text, 0, 0);
}

function renderWebToolResult(
	summary: string,
	failed: boolean,
	result: { content: Array<{ type: string; text?: string }> },
	expanded: boolean,
	theme: Theme,
	context: ToolRenderContext | undefined,
): Text {
	const text = result.content[0]?.type === "text" ? sanitizeTerminalText(result.content[0].text ?? "") : "";
	if (expanded) {
		return renderText(context?.lastComponent, text ? `${summary}\n${text}` : summary);
	}
	if (failed && text) {
		const { preview, clipped } = formatErrorPreview(text);
		const hint = clipped ? `\n${theme.fg("muted", formatExpandHint(context))}` : "";
		return renderText(context?.lastComponent, `${summary}\n${theme.fg("error", preview)}${hint}`);
	}
	return renderText(context?.lastComponent, `${summary} ${theme.fg("muted", formatExpandHint(context))}`);
}

export default function (pi: ExtensionAPI, searchOptions: WebSearchClientOptions = {}) {
	const webSearch = createWebSearchRunner(pi, searchOptions);

	pi.registerTool({
		name: "web_search",
		label: "Web Search",
		description:
			"Search the live web using Google Search grounding via Vertex AI (ADC) or Gemini API and return a concise answer with source URLs.",
		promptSnippet: "Search the live web for up-to-date docs, releases, or facts with citations",
		promptGuidelines: [
			"Use web_search for current releases, documentation lookups, or external facts instead of guessing or running curl in bash.",
		],
		annotations: READ_ONLY_OPEN_WORLD,
		parameters: Type.Object({
			query: Type.String({ description: "Search query or focused question" }),
			domain: Type.Optional(Type.String({ description: "Optional domain to prioritize (e.g., docs.python.org)" })),
		}),
		outputSchema: WebSearchOutputSchema,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			return webSearch.execute(params, signal, ctx);
		},
		renderCall(args, theme, context) {
			const safeArgs = args && typeof args === "object" ? args : {};
			const query = typeof safeArgs.query === "string" ? sanitizeTerminalText(safeArgs.query, true) : "";
			const domain = typeof safeArgs.domain === "string" ? sanitizeDomainFilter(safeArgs.domain) : undefined;
			const label = query || "...";
			const q = domain ? `${label} (site:${domain})` : label;
			return renderText(
				context?.lastComponent,
				theme.fg("toolTitle", theme.bold("web_search ")) + theme.fg("muted", q),
			);
		},
		renderResult(result, { expanded, isPartial }, theme, context) {
			if (isPartial || context?.isPartial) {
				return renderText(context?.lastComponent, theme.fg("warning", "searching..."));
			}
			const details = result.details as WebSearchDetails | undefined;
			const failed = Boolean(context?.isError || result.isError || details?.sourceCount === undefined);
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
		promptGuidelines: [
			"Use web_fetch to read public HTTPS pages, docs, or raw JSON/text URLs instead of invoking curl or wget in bash.",
		],
		annotations: READ_ONLY_OPEN_WORLD,
		parameters: Type.Object({
			url: Type.String({ description: "Public https:// URL to fetch" }),
			maxChars: Type.Optional(Type.Number({ description: "Maximum characters to return (default 16000, max 24000)" })),
		}),
		outputSchema: WebFetchOutputSchema,
		async execute(_toolCallId, params, signal) {
			return executeWebFetch(params.url, params.maxChars, signal);
		},
		renderCall(args, theme, context) {
			const rawUrl = args && typeof args === "object" && typeof args.url === "string" ? args.url : "";
			const url = sanitizeTerminalText(rawUrl, true) || "...";
			return renderText(
				context?.lastComponent,
				theme.fg("toolTitle", theme.bold("web_fetch ")) + theme.fg("muted", url),
			);
		},
		renderResult(result, { expanded, isPartial }, theme, context) {
			if (isPartial || context?.isPartial) {
				return renderText(context?.lastComponent, theme.fg("warning", "fetching..."));
			}
			const details = result.details as WebFetchDetails | undefined;
			const failed = Boolean(context?.isError || result.isError || details?.chars === undefined);
			const summary = !failed
				? theme.fg("muted", `${details!.chars} chars${details!.truncated ? " (truncated)" : ""}`)
				: theme.fg("error", "fetch failed");
			return renderWebToolResult(summary, failed, result, expanded, theme, context);
		},
	});
}
