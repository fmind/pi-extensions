import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import guardExtension, { evaluateGuard } from "../extensions/guard.ts";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

function collectTsFiles(dir: string): string[] {
	const results: string[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) results.push(...collectTsFiles(full));
		else if (entry.name.endsWith(".ts")) results.push(full);
	}
	return results.sort();
}

function makeGuardHandler() {
	let toolCallHandler: ((event: any, ctx: ExtensionContext) => Promise<any>) | undefined;
	const pi = {
		on(event: string, fn: any) {
			if (event === "tool_call") toolCallHandler = fn;
		},
	} as unknown as ExtensionAPI;
	guardExtension(pi);
	assert.ok(toolCallHandler, "guard extension must register a tool_call handler");
	return toolCallHandler;
}

function makeCtx(cwd: string, overrides: Partial<ExtensionContext> = {}): ExtensionContext {
	return {
		cwd,
		mode: "tui",
		hasUI: false,
		isProjectTrusted: () => false,
		ui: {
			confirm: async () => true,
			notify: () => {},
			theme: { fg: (_c, t) => t, bg: (_c, t) => t, bold: (t) => t, italic: (t) => t },
		},
		...overrides,
	};
}

describe("extensions ESM loading", () => {
	it("imports every extension TypeScript module cleanly under Node", async () => {
		const files = collectTsFiles(path.join(ROOT, "extensions"));
		assert.ok(files.length >= 9);
		for (const file of files) {
			const mod = await import(pathToFileURL(file).href);
			assert.ok(Object.keys(mod).length > 0, `empty exports for ${file}`);
		}
	});
});

describe("guard extension", () => {
	it("delegates allow, deny, confirm, powershell, subagent cwd, and fails closed with diagnostics", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-guard-test-"));
		const prevGuardPy = process.env.FMIND_GUARD_PY;
		try {
			const stubGuard = path.join(tmp, "stub_guard.py");
			fs.writeFileSync(
				stubGuard,
				[
					"import json, sys",
					'assert sys.argv[1:] == ["pi"]',
					"req = json.loads(sys.stdin.read())",
					'tool, inp = req["tool"], req["input"]',
					'if tool == "read" and inp.get("path") == "README.md":',
					'    out = {"decision": "allow"}',
					'elif tool == "bash" and inp.get("command") == "mkdir -p ." and inp.get("cwd") == "src":',
					'    out = {"decision": "allow"}',
					'elif tool == "bash" and inp.get("command") == "mkdir -p ." and inp.get("cwd") in (".agents", ".copilot"):',
					'    out = {"decision": "deny", "label": f"write-capable directory overlaps protected harness config/hook path: {inp.get(\'cwd\')}", "reason": "Blocked bash command (write overlap)"}',
					'elif tool == "bash" and inp.get("command") == "git reset --hard HEAD":',
					'    out = {"decision": "confirm", "label": "git reset --hard", "preview": "git reset --hard HEAD"}',
					"else:",
					'    out = {"decision": "deny", "label": "blocked", "reason": f"Blocked {tool}: {inp}"}',
					"print(json.dumps(out))",
				].join("\n"),
			);
			const badGuard = path.join(tmp, "bad_guard.py");
			fs.writeFileSync(badGuard, 'print("not json")\n');
			const crashGuard = path.join(tmp, "crash_guard.py");
			fs.writeFileSync(crashGuard, 'import sys; sys.stderr.write("policy parse boom\\n"); sys.exit(2)\n');

			process.env.FMIND_GUARD_PY = stubGuard;
			const handler = makeGuardHandler();
			const headless = makeCtx(tmp, { hasUI: false });
			const seenConfirmSignals: Array<AbortSignal | undefined> = [];
			const controller = new AbortController();
			const uiApprove = makeCtx(tmp, {
				hasUI: true,
				signal: controller.signal,
				ui: {
					...makeCtx(tmp).ui,
					confirm: async (_title, _msg, opts) => {
						seenConfirmSignals.push(opts?.signal);
						return true;
					},
				},
			});
			const uiDeny = makeCtx(tmp, {
				hasUI: true,
				ui: { ...makeCtx(tmp).ui, confirm: async () => false },
			});

			assert.equal(await handler({ toolName: "web_search", input: {} }, headless), undefined);
			assert.equal(await handler({ toolName: "read", input: { path: "README.md" } }, headless), undefined);
			assert.equal((await handler({ toolName: "read", input: { path: "~/.ssh/id_ed25519" } }, headless))?.block, true);

			// Confirm behavior + AbortSignal forwarding
			assert.equal(
				(await handler({ toolName: "bash", input: { command: "git reset --hard HEAD" } }, headless))?.block,
				true,
			);
			assert.equal(
				await handler({ toolName: "bash", input: { command: "git reset --hard HEAD" } }, uiApprove),
				undefined,
			);
			assert.equal(seenConfirmSignals[0], controller.signal);
			assert.equal(
				(await handler({ toolName: "bash", input: { command: "git reset --hard HEAD" } }, uiDeny))?.block,
				true,
			);

			// PowerShell must fail closed
			const psRes = await handler(
				{ toolName: "powershell", input: { command: "Get-Content ~/.ssh/id_rsa" } },
				headless,
			);
			assert.equal(psRes?.block, true);
			assert.match(psRes.reason, /powershell/i);

			// Subagent cwd must be validated via guard engine (single, parallel, chain, non-string)
			assert.equal(
				await handler({ toolName: "subagent", input: { agent: "worker", task: "x", cwd: "src" } }, headless),
				undefined,
			);
			const subBlocked = await handler(
				{ toolName: "subagent", input: { agent: "worker", task: "x", cwd: "~/.ssh" } },
				headless,
			);
			assert.equal(subBlocked?.block, true);
			const subParallelBlocked = await handler(
				{ toolName: "subagent", input: { tasks: [{ agent: "worker", task: "x", cwd: "~/.pi/agent" }] } },
				headless,
			);
			assert.equal(subParallelBlocked?.block, true);
			const subWriteOverlapBlocked = await handler(
				{ toolName: "subagent", input: { agent: "worker", task: "x", cwd: ".agents" } },
				headless,
			);
			assert.equal(subWriteOverlapBlocked?.block, true);
			assert.match(subWriteOverlapBlocked.reason, /Blocked subagent cwd:.*write-capable directory overlaps/i);
			const subChainBlocked = await handler(
				{ toolName: "subagent", input: { chain: [{ agent: "worker", task: "x", cwd: ".copilot" }] } },
				headless,
			);
			assert.equal(subChainBlocked?.block, true);
			const subBadCwdType = await handler(
				{ toolName: "subagent", input: { agent: "worker", task: "x", cwd: 123 } },
				headless,
			);
			assert.equal(subBadCwdType?.block, true);

			// Malformed JSON fails closed
			process.env.FMIND_GUARD_PY = badGuard;
			const badRes = await evaluateGuard("read", { path: "README.md" }, tmp);
			assert.equal(badRes.decision, "deny");
			assert.match(badRes.reason ?? "", /invalid response/i);

			// Non-zero exit includes stderr diagnostic
			process.env.FMIND_GUARD_PY = crashGuard;
			const crashRes = await evaluateGuard("read", { path: "README.md" }, tmp);
			assert.equal(crashRes.decision, "deny");
			assert.match(crashRes.reason ?? "", /exit 2/);
			assert.match(crashRes.reason ?? "", /policy parse boom/);

			// Missing script fails closed with script diagnostic
			process.env.FMIND_GUARD_PY = `${stubGuard}.missing`;
			const missingRes = await evaluateGuard("read", { path: "README.md" }, tmp);
			assert.equal(missingRes.decision, "deny");
			assert.match(missingRes.reason ?? "", /stub_guard\.py\.missing/);

			// Sync spawn failure (NUL byte in argv) fails closed without TDZ ReferenceError
			const nulRes = await evaluateGuard("read", { path: "README.md" }, tmp, new AbortController().signal, {
				scriptPath: `${stubGuard}\0bad`,
			});
			assert.equal(nulRes.decision, "deny");
			assert.match(nulRes.reason ?? "", /Guard engine unavailable/);

			// Slow guard times out and fails closed with timeout diagnostic
			const slowGuard = path.join(tmp, "slow_guard.py");
			fs.writeFileSync(slowGuard, "import time; time.sleep(5)\n");
			const timeoutRes = await evaluateGuard("read", { path: "README.md" }, tmp, undefined, {
				scriptPath: slowGuard,
				timeoutMs: 80,
			});
			assert.equal(timeoutRes.decision, "deny");
			assert.match(timeoutRes.reason ?? "", /timed out/i);

			// In-flight abort kills running slow guard promptly and fails closed
			const inFlightCtrl = new AbortController();
			const abortStart = Date.now();
			setTimeout(() => inFlightCtrl.abort(), 60);
			const inFlightRes = await evaluateGuard("read", { path: "README.md" }, tmp, inFlightCtrl.signal, {
				scriptPath: slowGuard,
				timeoutMs: 5_000,
			});
			assert.equal(inFlightRes.decision, "deny");
			assert.match(inFlightRes.reason ?? "", /aborted/i);
			assert.ok(Date.now() - abortStart < 2_000, "in-flight abort must settle promptly");

			// Pre-aborted signal fails closed immediately
			process.env.FMIND_GUARD_PY = stubGuard;
			const abortedCtrl = new AbortController();
			abortedCtrl.abort();
			const abortRes = await evaluateGuard("read", { path: "README.md" }, tmp, abortedCtrl.signal);
			assert.equal(abortRes.decision, "deny");
			assert.match(abortRes.reason ?? "", /aborted/i);
		} finally {
			if (prevGuardPy === undefined) delete process.env.FMIND_GUARD_PY;
			else process.env.FMIND_GUARD_PY = prevGuardPy;
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});
