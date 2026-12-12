/**
 * Shared terminal sanitization, timer, path-normalization, and expand-hint helpers
 * across personal Pi extensions.
 */

import type { ToolRenderContext } from "@earendil-works/pi-coding-agent";

const ANSI_OSC_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
const SINGLE_LINE_CTRL_RE = /[\x00-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const MULTILINE_CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]+:/;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/;

export function sanitizeTerminalText(value: string, singleLine = false): string {
	const withoutAnsi = value.replace(ANSI_OSC_RE, "");
	if (singleLine) {
		return withoutAnsi.replace(SINGLE_LINE_CTRL_RE, " ").replace(/\s+/g, " ").trim();
	}
	return withoutAnsi.replace(/\r\n?/g, "\n").replace(MULTILINE_CTRL_RE, "");
}

export function unrefTimer(timer: unknown): void {
	(timer as { unref?: () => void } | undefined)?.unref?.();
}

export function formatExpandHint(context: ToolRenderContext | undefined): string {
	const hint = context?.keyHint?.("app.tools.expand", "to expand");
	return `(${hint || "ctrl+o to expand"})`;
}

export function validatePathNormalization(
	value: string,
	field: string,
	options: { allowLeadingAt?: boolean; rejectTilde?: boolean; rejectEmpty?: boolean } = {},
): string | undefined {
	if (options.rejectEmpty && value.length === 0) {
		return `Blocked ${field}: empty path is not allowed`;
	}
	if (CTRL_CHAR_RE.test(value)) {
		return `Blocked ${field}: control characters are not allowed`;
	}
	if (value !== value.trim()) {
		return `Blocked ${field}: leading or trailing whitespace is not allowed`;
	}
	const hasLeadingAt = Boolean(options.allowLeadingAt && value.startsWith("@"));
	const effective = hasLeadingAt ? value.slice(1) : value;
	if (hasLeadingAt) {
		if (effective.length === 0) {
			return `Blocked ${field}: bare @ path is not allowed`;
		}
		if (effective !== effective.trim()) {
			return `Blocked ${field}: whitespace after @ prefix is not allowed`;
		}
	}
	if (URI_SCHEME_RE.test(effective)) {
		return `Blocked ${field}: URI scheme paths are not allowed`;
	}
	if (options.rejectTilde && effective.startsWith("~")) {
		return `Blocked ${field}: tilde paths are not allowed`;
	}
	return undefined;
}
