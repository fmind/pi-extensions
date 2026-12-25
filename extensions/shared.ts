/**
 * Shared terminal sanitization and expand-hint helpers across personal Pi extensions.
 */

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ToolRenderContext } from "@earendil-works/pi-coding-agent";

const ANSI_OSC_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[PX^_][^\x1b]*\x1b\\)/g;
const SINGLE_LINE_CTRL_RE = /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const MULTILINE_CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export function sanitizeTerminalText(value: string, singleLine = false): string {
	const withoutAnsi = value.replace(ANSI_OSC_RE, "");
	if (singleLine) {
		return withoutAnsi.replace(SINGLE_LINE_CTRL_RE, " ").replace(/\s+/g, " ").trim();
	}
	return withoutAnsi.replace(/\r\n?/g, "\n").replace(MULTILINE_CTRL_RE, "");
}

export function sliceSafe(value: string, maxChars: number): string {
	if (maxChars <= 0) return "";
	if (value.length <= maxChars) return value;
	let end = maxChars;
	const lastCode = value.charCodeAt(end - 1);
	if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
		end -= 1;
	}
	return value.slice(0, end);
}

export function formatErrorPreview(text: string, maxChars = 120): { preview: string; clipped: boolean } {
	const clean = sanitizeTerminalText(text);
	const firstLine = clean.split("\n")[0]?.trim() ?? "";
	const clipped = clean.includes("\n") || firstLine.length > maxChars;
	const preview = firstLine.length > maxChars ? `${sliceSafe(firstLine, maxChars)}...` : firstLine;
	return { preview: preview || "(no output)", clipped };
}

export function formatExpandHint(context: ToolRenderContext | undefined): string {
	const hint = context?.keyHint?.("app.tools.expand", "to expand");
	return `(${hint || "ctrl+o to expand"})`;
}

export function toolError<T>(text: string, details: T): AgentToolResult<T> {
	return {
		content: [{ type: "text", text }],
		details,
		isError: true,
	};
}
