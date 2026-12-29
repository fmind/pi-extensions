/**
 * Official Google Search grounding tool for Pi.
 *
 * Uses documented Vertex AI (`aiplatform.googleapis.com`) or Gemini Developer API
 * (`generativelanguage.googleapis.com`) endpoints only, with zero third-party deps.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { READ_ONLY_OPEN_WORLD, renderSummaryResult, renderText, sanitizeTerminalText } from "../../lib/shared.ts";
import {
	createWebSearchRunner,
	sanitizeDomainFilter,
	type WebSearchClientOptions,
	type WebSearchDetails,
} from "./search.ts";

const WebSearchOutputSchema = Type.Object({
	answer: Type.String(),
	sources: Type.Array(Type.Object({ title: Type.String(), uri: Type.String() })),
	queries: Type.Array(Type.String()),
	backend: Type.String(),
});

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
			return renderSummaryResult(summary, failed, result, expanded, theme, context);
		},
	});
}
