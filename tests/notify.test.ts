import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import notifyExtension, { sanitizeNotifyText } from "../extensions/notify.ts";

function captureNotify(
	envOverrides: Record<string, string | undefined>,
	isTTY: boolean,
	run: (handlers: Record<string, (event: any, ctx: ExtensionContext) => Promise<void>>) => Promise<void>,
): Promise<string[]> {
	const handlers: Record<string, (event: any, ctx: ExtensionContext) => Promise<void>> = {};
	const pi = {
		on(event: string, fn: any) {
			handlers[event] = fn;
		},
	} as unknown as ExtensionAPI;
	notifyExtension(pi);

	const prevEnv: Record<string, string | undefined> = {};
	for (const [k, v] of Object.entries(envOverrides)) {
		prevEnv[k] = process.env[k];
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	const writes: string[] = [];
	const origWrite = process.stdout.write;
	const origIsTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
	Object.defineProperty(process.stdout, "isTTY", { value: isTTY, configurable: true });
	(process.stdout as any).write = (chunk: string | Uint8Array) => {
		writes.push(String(chunk));
		return true;
	};

	return run(handlers)
		.finally(() => {
			(process.stdout as any).write = origWrite;
			if (origIsTTY) Object.defineProperty(process.stdout, "isTTY", origIsTTY);
			else delete (process.stdout as any).isTTY;
			for (const [k, v] of Object.entries(prevEnv)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		})
		.then(() => writes);
}

function makeCtx(mode: ExtensionContext["mode"]): ExtensionContext {
	return {
		cwd: "/tmp",
		mode,
		hasUI: mode === "tui" || mode === "rpc",
		isProjectTrusted: () => false,
		ui: {
			confirm: async () => false,
			notify: () => {},
			theme: { fg: (_c, t) => t, bg: (_c, t) => t, bold: (t) => t, italic: (t) => t },
		},
	};
}

describe("notify extension", () => {
	it("sanitizes OSC, CSI, control characters, Bidi overrides, and delimiter punctuation", () => {
		const injected = "Repo\x1b]52;c;ZGF0YQ==\x07; title:\n\x1b[31mred\x1b[0m\u202e\u2066\u200f\x07end";
		assert.equal(sanitizeNotifyText(injected), "Repo title red end");
	});

	it("emits OSC 777 in TUI mode outside Zellij and skips aborted runs", async () => {
		const writes = await captureNotify({ ZELLIJ: undefined, KITTY_WINDOW_ID: undefined }, true, async (h) => {
			await h.agent_settled({ aborted: true }, makeCtx("tui"));
			await h.agent_settled({ aborted: false }, makeCtx("tui"));
			await h.ui_prompt_start({ title: "Approve; deploy:\x07now" }, makeCtx("tui"));
		});
		assert.deepEqual(writes, [
			"\x1b]777;notify;Pi;Ready for input\x07",
			"\x1b]777;notify;Pi;Input needed Approve deploy now\x07",
		]);
	});

	it("emits OSC 99 in Kitty TUI mode", async () => {
		const writes = await captureNotify({ ZELLIJ: undefined, KITTY_WINDOW_ID: "42" }, true, async (h) => {
			await h.agent_settled({ aborted: false }, makeCtx("tui"));
		});
		assert.deepEqual(writes, ["\x1b]99;i=1:d=0;Pi\x1b\\", "\x1b]99;i=1:p=body;Ready for input\x1b\\"]);
	});

	it("suppresses output inside Zellij, on non-TTY, and in json/rpc/print modes", async () => {
		const zellijWrites = await captureNotify({ ZELLIJ: "1", KITTY_WINDOW_ID: undefined }, true, async (h) => {
			await h.agent_settled({ aborted: false }, makeCtx("tui"));
		});
		assert.deepEqual(zellijWrites, []);

		const nonTtyWrites = await captureNotify({ ZELLIJ: undefined, KITTY_WINDOW_ID: undefined }, false, async (h) => {
			await h.agent_settled({ aborted: false }, makeCtx("tui"));
		});
		assert.deepEqual(nonTtyWrites, []);

		const nonTuiWrites = await captureNotify({ ZELLIJ: undefined, KITTY_WINDOW_ID: undefined }, true, async (h) => {
			await h.agent_settled({ aborted: false }, makeCtx("json"));
			await h.agent_settled({ aborted: false }, makeCtx("rpc"));
			await h.ui_prompt_start({ title: "Prompt" }, makeCtx("rpc"));
			await h.agent_settled({ aborted: false }, makeCtx("print"));
		});
		assert.deepEqual(nonTuiWrites, []);
	});
});
