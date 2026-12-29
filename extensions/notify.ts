/**
 * Desktop notifications for Pi via native terminal escape sequences.
 *
 * Emits OSC 777 (Ghostty, iTerm2, WezTerm) or OSC 99 (Kitty) in TUI mode outside Zellij
 * (inside Zellij 0.46+, Pi's native OSC 7501 attention handles desktop alerts cleanly
 * without duplicate popups). Sanitizes text to block terminal escape injection.
 */

import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { sanitizeTerminalText, sliceSafe } from "../lib/shared.ts";

const MAX_NOTIFY_LEN = 120;

export function sanitizeNotifyText(value: string): string {
	const cleaned = sanitizeTerminalText(value, true).replace(/;/g, " ").replace(/\s+/g, " ").trim();
	return sliceSafe(cleaned, MAX_NOTIFY_LEN).trim();
}

function formatNotifyTitle(pi: ExtensionAPI, cwd: string): string {
	const rawLabel = pi.getSessionName?.() || path.basename(cwd);
	const safeLabel = sliceSafe(sanitizeNotifyText(rawLabel), MAX_NOTIFY_LEN - 5).trim();
	return safeLabel ? `Pi (${safeLabel})` : "Pi";
}

function sendNotification(title: string, body: string): void {
	if (!process.stdout.isTTY || process.env.ZELLIJ) return;
	const safeTitle = sanitizeNotifyText(title) || "Pi";
	const safeBody = sanitizeNotifyText(body);
	if (!safeBody) return;
	if (process.env.KITTY_WINDOW_ID) {
		process.stdout.write(`\x1b]99;i=1:d=0;${safeTitle}\x1b\\`);
		process.stdout.write(`\x1b]99;i=1:p=body;${safeBody}\x1b\\`);
		return;
	}
	process.stdout.write(`\x1b]777;notify;${safeTitle};${safeBody}\x07`);
}

export default function (pi: ExtensionAPI) {
	pi.on("agent_settled", async (event, ctx) => {
		if (event.aborted || ctx.mode !== "tui") return;
		sendNotification(formatNotifyTitle(pi, ctx.cwd), "Ready for input");
	});

	pi.on("ui_prompt_start", async (event, ctx) => {
		if (ctx.mode !== "tui") return;
		const body = event.title ? `Input needed: ${event.title}` : "Input needed";
		sendNotification(formatNotifyTitle(pi, ctx.cwd), body);
	});
}
