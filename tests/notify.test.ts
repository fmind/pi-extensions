import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import notifyExtension, { sanitizeNotifyText } from "../extensions/notify.ts";
import { makeCtx, withEnv } from "./helpers.ts";

function captureNotify(
	envOverrides: Record<string, string | undefined>,
	isTTY: boolean,
	run: (handlers: Record<string, (event: any, ctx: ExtensionContext) => Promise<void>>) => Promise<void>,
	sessionName?: string,
): Promise<string[]> {
	const handlers: Record<string, (event: any, ctx: ExtensionContext) => Promise<void>> = {};
	const pi = {
		on(event: string, fn: any) {
			handlers[event] = fn;
			return () => {};
		},
		getSessionName: () => sessionName,
	} as unknown as ExtensionAPI;
	notifyExtension(pi);

	return withEnv(envOverrides, async () => {
		const writes: string[] = [];
		const origWrite = process.stdout.write;
		const origIsTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
		Object.defineProperty(process.stdout, "isTTY", { value: isTTY, configurable: true });
		(process.stdout as any).write = (chunk: string | Uint8Array) => {
			writes.push(String(chunk));
			return true;
		};
		try {
			await run(handlers);
		} finally {
			(process.stdout as any).write = origWrite;
			if (origIsTTY) Object.defineProperty(process.stdout, "isTTY", origIsTTY);
			else delete (process.stdout as any).isTTY;
		}
		return writes;
	});
}

describe("notify extension", () => {
	it("sanitizes OSC, CSI, DCS, APC, control characters, Bidi overrides, ALM, and semicolons while keeping colons", () => {
		const injected =
			"Repo\x1b]52;c;ZGF0YQ==\x07; title:\n\x1b[31mred\x1b[0m\x1bP1$q\x1b\\\x1b_app\x1b\\\u061c\u202e\u2066\u200f\x07end";
		assert.equal(sanitizeNotifyText(injected), "Repo title: red end");
	});

	it("truncates sanitized notification text safely at UTF-16 surrogate boundaries and drops control-only bodies", async () => {
		const longText = "a".repeat(200);
		assert.equal(sanitizeNotifyText(longText).length, 120);
		assert.equal(sanitizeNotifyText("\x1b[31m\x1b[0m\u202e;:   "), ":");
		assert.equal(sanitizeNotifyText("\x1b[31m\x1b[0m\u202e;   "), "");

		const boundaryEmoji = `${"a".repeat(119)}🚀`;
		const truncatedEmoji = sanitizeNotifyText(boundaryEmoji);
		assert.equal(truncatedEmoji.length, 119);
		assert.equal(truncatedEmoji.charCodeAt(truncatedEmoji.length - 1) >= 0xd800, false);

		const writes = await captureNotify({ ZELLIJ: undefined, KITTY_WINDOW_ID: undefined }, true, async (h) => {
			await h.ui_prompt_start!({ title: longText }, makeCtx("/tmp", { mode: "tui" }));
		});
		assert.equal(writes.length, 1);
		const body = writes[0]!.split(";")[3]!.replace(/\x07$/, "");
		assert.equal(body.length, 120);
	});

	it("emits OSC 777 with cwd or session-name title outside Zellij and skips aborted runs", async () => {
		const writes = await captureNotify({ ZELLIJ: undefined, KITTY_WINDOW_ID: undefined }, true, async (h) => {
			await h.agent_settled!({ aborted: true }, makeCtx("/tmp", { mode: "tui" }));
			await h.agent_settled!({ aborted: false }, makeCtx("/tmp/my-repo", { mode: "tui" }));
			await h.ui_prompt_start!({ title: "Approve; deploy:\x07now" }, makeCtx("/tmp/my-repo", { mode: "tui" }));
		});
		assert.deepEqual(writes, [
			"\x1b]777;notify;Pi (my-repo);Ready for input\x07",
			"\x1b]777;notify;Pi (my-repo);Input needed: Approve deploy: now\x07",
		]);

		const namedWrites = await captureNotify(
			{ ZELLIJ: undefined, KITTY_WINDOW_ID: undefined },
			true,
			async (h) => {
				await h.agent_settled!({ aborted: false }, makeCtx("/tmp/my-repo", { mode: "tui" }));
			},
			"auth-refactor",
		);
		assert.deepEqual(namedWrites, ["\x1b]777;notify;Pi (auth-refactor);Ready for input\x07"]);

		const rootWrites = await captureNotify({ ZELLIJ: undefined, KITTY_WINDOW_ID: undefined }, true, async (h) => {
			await h.agent_settled!({ aborted: false }, makeCtx("/", { mode: "tui" }));
		});
		assert.deepEqual(rootWrites, ["\x1b]777;notify;Pi;Ready for input\x07"]);
	});

	it("emits OSC 99 in Kitty TUI mode", async () => {
		const writes = await captureNotify({ ZELLIJ: undefined, KITTY_WINDOW_ID: "42" }, true, async (h) => {
			await h.agent_settled!({ aborted: false }, makeCtx("/tmp/demo", { mode: "tui" }));
		});
		assert.deepEqual(writes, ["\x1b]99;i=1:d=0;Pi (demo)\x1b\\", "\x1b]99;i=1:p=body;Ready for input\x1b\\"]);
	});

	it("suppresses output inside Zellij, on non-TTY, and in json/rpc/print modes", async () => {
		const zellijWrites = await captureNotify({ ZELLIJ: "1", KITTY_WINDOW_ID: undefined }, true, async (h) => {
			await h.agent_settled!({ aborted: false }, makeCtx("/tmp", { mode: "tui" }));
		});
		assert.deepEqual(zellijWrites, []);

		const nonTtyWrites = await captureNotify({ ZELLIJ: undefined, KITTY_WINDOW_ID: undefined }, false, async (h) => {
			await h.agent_settled!({ aborted: false }, makeCtx("/tmp", { mode: "tui" }));
		});
		assert.deepEqual(nonTtyWrites, []);

		const nonTuiWrites = await captureNotify({ ZELLIJ: undefined, KITTY_WINDOW_ID: undefined }, true, async (h) => {
			await h.agent_settled!({ aborted: false }, makeCtx("/tmp", { mode: "json" }));
			await h.agent_settled!({ aborted: false }, makeCtx("/tmp", { mode: "rpc", hasUI: true }));
			await h.ui_prompt_start!({ title: "Prompt" }, makeCtx("/tmp", { mode: "rpc", hasUI: true }));
			await h.agent_settled!({ aborted: false }, makeCtx("/tmp", { mode: "print" }));
		});
		assert.deepEqual(nonTuiWrites, []);
	});
});
