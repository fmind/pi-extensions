/**
 * Shared terminal sanitization, UTF-8 truncation, abort-racing, and TUI helpers across personal Pi extensions.
 */

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type Theme,
	type ToolAnnotations,
	type ToolRenderContext,
	truncateHead,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

export const READ_ONLY_OPEN_WORLD: ToolAnnotations = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: true,
};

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

export function truncateBoundedHead(
	text: string,
	options: {
		maxBytes?: number;
		maxLines?: number;
		formatNotice?: (omittedBytes: number) => string;
	} = {},
): { text: string; truncated: boolean } {
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
	const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
	const head = truncateHead(text, { maxBytes, maxLines });
	if (!head.truncated) {
		return { text, truncated: false };
	}
	const formatNotice = options.formatNotice ?? ((omitted: number) => `[Output truncated: ${omitted} bytes omitted.]`);
	if (head.content) {
		const omitted = Math.max(0, head.totalBytes - head.outputBytes);
		return { text: `${head.content}\n\n${formatNotice(omitted)}`, truncated: true };
	}
	const clipped = truncateUtf8Bytes(text, maxBytes);
	if (clipped.omitted === 0) {
		return { text: clipped.text, truncated: false };
	}
	const notice = formatNotice(clipped.omitted);
	return { text: clipped.text ? `${clipped.text}\n\n${notice}` : notice, truncated: true };
}

export function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(new Error("aborted"));
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(new Error("aborted"));
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(val) => {
				signal.removeEventListener("abort", onAbort);
				resolve(val);
			},
			(err) => {
				signal.removeEventListener("abort", onAbort);
				reject(err);
			},
		);
	});
}

export function renderText(lastComponent: unknown, text: string): Text {
	if (lastComponent instanceof Text && typeof lastComponent.setText === "function") {
		lastComponent.setText(text);
		return lastComponent;
	}
	return new Text(text, 0, 0);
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

export function renderSummaryResult(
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

export function toolError<T>(text: string, details: T): AgentToolResult<T> {
	return {
		content: [{ type: "text", text }],
		details,
		isError: true,
	};
}
