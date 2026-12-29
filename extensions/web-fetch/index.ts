/**
 * SSRF-pinned HTTPS web_fetch tool for Pi.
 *
 * Fetches public HTTPS pages, docs, or text/JSON endpoints with pre-validated public IP
 * pinning across every redirect hop and bounded decompression.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { READ_ONLY_OPEN_WORLD, renderSummaryResult, renderText, sanitizeTerminalText } from "../../lib/shared.ts";
import { executeWebFetch, type WebFetchDetails, type WebFetchOptions } from "./fetch.ts";

const WebFetchOutputSchema = Type.Object({
	url: Type.String(),
	body: Type.String(),
	contentType: Type.String(),
	chars: Type.Number(),
	truncated: Type.Boolean(),
});

export default function (pi: ExtensionAPI, fetchOptions: WebFetchOptions = {}) {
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
			return executeWebFetch(params.url, params.maxChars, signal, fetchOptions);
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
			return renderSummaryResult(summary, failed, result, expanded, theme, context);
		},
	});
}
