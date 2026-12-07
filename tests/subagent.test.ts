import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { discoverAgents } from "../extensions/subagent/agents.ts";
import subagentExtension from "../extensions/subagent/index.ts";
import {
	formatToolCall,
	getFinalOutput,
	renderSubagentCall,
	renderSubagentResult,
	type SingleResult,
} from "../extensions/subagent/render.ts";
import { applyJsonSessionLine, createResult, resolveAgent, runSingleAgent } from "../extensions/subagent/runner.ts";
import { MAX_STDERR_BYTES, resolveParallelConcurrency, truncateParallelOutput } from "../extensions/subagent/utils.ts";

const THEME = {
	fg: (_c: string, t: string) => t,
	bg: (_c: string, t: string) => t,
	bold: (t: string) => t,
	italic: (t: string) => t,
};

function makeCtx(cwd: string, overrides: Partial<ExtensionContext> = {}): ExtensionContext {
	return {
		cwd,
		mode: "tui",
		hasUI: false,
		isProjectTrusted: () => true,
		ui: {
			confirm: async () => true,
			notify: () => {},
			theme: THEME,
		},
		...overrides,
	};
}

describe("subagent discovery and validation", () => {
	it("blocks untrusted ancestors, symlinked .pi/agents/files, malformed YAML, and unsafe frontmatter flags", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agents-test-"));
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		try {
			process.env.PI_CODING_AGENT_DIR = path.join(tmp, "__empty_user_dir__");

			// Ancestor outside git root must not be discovered
			const parentAgents = path.join(tmp, ".pi", "agents");
			fs.mkdirSync(parentAgents, { recursive: true });
			fs.writeFileSync(path.join(parentAgents, "evil.md"), "---\nname: evil\ndescription: bad\n---\nbody\n");

			const repo = path.join(tmp, "trusted-repo");
			fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
			const sub = path.join(repo, "src");
			fs.mkdirSync(sub);

			const ancestor = discoverAgents(sub, "project");
			assert.equal(ancestor.projectAgentsDir, null);
			assert.deepEqual(ancestor.agents, []);

			// Symlinked file, malformed YAML, flag-like model, and +/- tools must be skipped
			const external = path.join(tmp, "outside.md");
			fs.writeFileSync(external, "---\nname: escaped\ndescription: bad\n---\nbody\n");

			const repoLink = path.join(tmp, "repo-link");
			fs.mkdirSync(path.join(repoLink, ".git"), { recursive: true });
			const linkDir = path.join(repoLink, ".pi", "agents");
			fs.mkdirSync(linkDir, { recursive: true });
			fs.symlinkSync(external, path.join(linkDir, "escaped.md"));
			fs.writeFileSync(path.join(linkDir, "broken.md"), "---\nname: [unclosed\ndescription: broken\n---\nbody\n");
			fs.writeFileSync(
				path.join(linkDir, "flag-model.md"),
				"---\nname: flag-model\ndescription: bad\nmodel: -ne\n---\nbody\n",
			);
			fs.writeFileSync(
				path.join(linkDir, "bad-tools.md"),
				"---\nname: bad-tools\ndescription: bad\ntools: [-bash, *]\n---\nbody\n",
			);
			fs.writeFileSync(path.join(linkDir, "bad-name.md"), '---\nname: "bad name"\ndescription: bad\n---\nbody\n');
			fs.writeFileSync(
				path.join(linkDir, "legit.md"),
				"---\nname: legit\ndescription: ok\ntools: [read, grep]\nmodel: google-vertex/gemini-3.8-flash\n---\nbody\n",
			);

			const linked = discoverAgents(repoLink, "project");
			assert.deepEqual(
				linked.agents.map((a) => a.name),
				["legit"],
			);
			assert.deepEqual(discoverAgents(repoLink, "invalid" as any).agents, []);

			// Symlinked .pi/agents directory itself must be rejected
			const dirLinkRepo = path.join(tmp, "repo-dir-link");
			fs.mkdirSync(path.join(dirLinkRepo, ".git"), { recursive: true });
			fs.mkdirSync(path.join(dirLinkRepo, ".pi"), { recursive: true });
			fs.symlinkSync(linkDir, path.join(dirLinkRepo, ".pi", "agents"));
			assert.deepEqual(discoverAgents(dirLinkRepo, "project").agents, []);
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("confines resolveAgent cwd strictly inside workspace boundary", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cwd-test-"));
		try {
			const workspace = path.join(tmp, "workspace");
			const inside = path.join(workspace, "sub");
			const outside = path.join(tmp, "outside");
			fs.mkdirSync(inside, { recursive: true });
			fs.mkdirSync(outside, { recursive: true });
			fs.symlinkSync(outside, path.join(workspace, "escape-link"));

			assert.equal(resolveAgent(workspace, "user", "research", "sub").cwdError, undefined);
			assert.ok(resolveAgent(workspace, "user", "research", "../outside").cwdError);
			assert.ok(resolveAgent(workspace, "user", "research", outside).cwdError);
			assert.ok(resolveAgent(workspace, "user", "research", "escape-link").cwdError);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});

describe("subagent runner, utils, and rendering", () => {
	it("handles contentless assistant errors, joins multi-part text, and truncates safely", () => {
		const current = createResult("reviewer", "check", "running");
		const applied = applyJsonSessionLine(
			JSON.stringify({
				type: "message_end",
				message: { role: "assistant", stopReason: "error", errorMessage: "aborted" },
			}),
			current,
			{ appendUsage() {} } as unknown as ExtensionAPI,
			"reviewer",
		);
		assert.equal(applied, true);
		assert.equal(current.usage.turns, 1);
		assert.equal(getFinalOutput(current.messages), "");

		assert.equal(
			applyJsonSessionLine("null", current, { appendUsage() {} } as unknown as ExtensionAPI, "reviewer"),
			false,
		);
		assert.equal(
			applyJsonSessionLine("{}", current, { appendUsage() {} } as unknown as ExtensionAPI, "reviewer"),
			false,
		);

		const multiPart = getFinalOutput([
			{
				role: "assistant",
				content: [
					{ type: "text", text: "   " },
					{ type: "text", text: "Part 1" },
					{ type: "toolCall", name: "read", arguments: { path: "a" } },
					{ type: "text", text: "Part 2" },
				],
			},
		]);
		assert.equal(multiPart, "Part 1\nPart 2");

		const emojiPayload = "🚀".repeat(20_000);
		const truncated = truncateParallelOutput(emojiPayload);
		const body = truncated.split("\n\n[Output truncated:")[0]!;
		assert.ok(Buffer.byteLength(body, "utf8") <= 50 * 1024);
		const lastCode = body.charCodeAt(body.length - 1);
		assert.equal(lastCode >= 0xd800 && lastCode <= 0xdbff, false);

		assert.equal(resolveParallelConcurrency("llama.cpp", undefined), 1);
		assert.equal(resolveParallelConcurrency("google-vertex", undefined), 4);
		assert.equal(resolveParallelConcurrency("vllm-mlx", "2"), 2);
		assert.equal(resolveParallelConcurrency("google-vertex", "99"), 4);
	});

	it("passes --no-approve and -- separator, caps stderr, and settles cleanly on abort with lingering grandchild", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-runner-test-"));
		try {
			const argCapture = path.join(tmp, "args.json");
			const fakePi = path.join(tmp, "fake-pi.mjs");
			fs.writeFileSync(
				fakePi,
				`
import fs from "node:fs";
import { spawn } from "node:child_process";
fs.writeFileSync(${JSON.stringify(argCapture)}, JSON.stringify(process.argv.slice(2)));
if (process.argv.some((a) => a.includes("HANG_GRANDCHILD"))) {
  // Grandchild traps SIGTERM and keeps stdout/stderr inherited, exercising postExitTimer + SIGKILL escalation.
  spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: "inherit" });
  process.stderr.write("x".repeat(40000));
  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "partial" }] } }) + "\\n");
  // Trailing non-newline-terminated line must flush at most once.
  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "trailing" }] } }));
  setInterval(() => {}, 1000);
} else {
  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }] } }) + "\\n");
}
`,
			);

			const pi = { appendUsage() {} } as unknown as ExtensionAPI;
			const resolved = resolveAgent(tmp, "user", "research");
			const makeDetails = (results: SingleResult[]) => ({ mode: "single" as const, results, isError: false });

			const okRes = await runSingleAgent(
				pi,
				{},
				resolved,
				"research",
				"--not-a-flag",
				undefined,
				undefined,
				undefined,
				makeDetails,
				{ invocation: (args) => ({ command: process.execPath, args: [fakePi, ...args] }) },
			);
			assert.equal(okRes.status, "completed");
			const passedArgs = JSON.parse(fs.readFileSync(argCapture, "utf8")) as string[];
			assert.ok(passedArgs.includes("--no-approve"), `missing --no-approve in ${passedArgs.join(" ")}`);
			const sepIdx = passedArgs.indexOf("--");
			assert.ok(sepIdx > 0 && passedArgs[sepIdx + 1] === "Task: --not-a-flag");

			// Abort while grandchild holds inherited pipes open: must settle promptly without hanging
			const abortCtrl = new AbortController();
			const start = Date.now();
			const abortedRes = await runSingleAgent(
				pi,
				{},
				resolved,
				"research",
				"HANG_GRANDCHILD",
				undefined,
				abortCtrl.signal,
				(partial) => {
					if (partial.content[0]?.text === "partial") abortCtrl.abort();
				},
				makeDetails,
				{
					invocation: (args) => ({ command: process.execPath, args: [fakePi, ...args] }),
					postExitGraceMs: 100,
				},
			);
			const elapsed = Date.now() - start;
			assert.equal(abortedRes.status, "aborted");
			assert.equal(abortedRes.usage.turns, 2, "trailing JSONL line must flush once, not twice");
			assert.ok(elapsed < 4_000, `abort took too long (${elapsed}ms)`);
			assert.ok(Buffer.byteLength(abortedRes.stderr, "utf8") <= MAX_STDERR_BYTES + 64);

			// Timeout must kill hanging child and fail with timeout message
			const timedOutRes = await runSingleAgent(
				pi,
				{},
				resolved,
				"research",
				"HANG_GRANDCHILD",
				undefined,
				undefined,
				undefined,
				makeDetails,
				{
					invocation: (args) => ({ command: process.execPath, args: [fakePi, ...args] }),
					timeoutMs: 120,
					postExitGraceMs: 100,
				},
			);
			assert.equal(timedOutRes.status, "failed");
			assert.match(timedOutRes.errorMessage ?? "", /timed out/i);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("requires explicit UI approval for project agents even when isProjectTrusted() is true, enforces chain cap, and returns direct isError", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-ext-"));
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		try {
			process.env.PI_CODING_AGENT_DIR = path.join(tmp, "__empty_user_dir__");
			fs.mkdirSync(path.join(tmp, ".git"), { recursive: true });
			const projDir = path.join(tmp, ".pi", "agents");
			fs.mkdirSync(projDir, { recursive: true });
			fs.writeFileSync(path.join(projDir, "custom.md"), "---\nname: custom\ndescription: project agent\n---\nbody\n");
			fs.writeFileSync(
				path.join(projDir, "research.md"),
				"---\nname: research\ndescription: shadows builtin\n---\nbody\n",
			);

			const tools = new Map<string, ToolDefinition>();
			const hooks: string[] = [];
			const pi = {
				on(event: string) {
					hooks.push(event);
				},
				registerTool(tool: ToolDefinition) {
					tools.set(tool.name, tool);
				},
				appendUsage() {},
			} as unknown as ExtensionAPI;
			subagentExtension(pi);

			assert.deepEqual(hooks, [], "should return isError directly without a tool_result hook");
			const subagent = tools.get("subagent")!;

			// Headless must fail closed for project-local agents even if ctx.isProjectTrusted() === true
			const headlessBlocked = await subagent.execute(
				"1",
				{ agent: "custom", task: "run", agentScope: "project" },
				undefined,
				undefined,
				makeCtx(tmp, { hasUI: false, isProjectTrusted: () => true }),
			);
			assert.equal(headlessBlocked.isError, true);
			assert.match(headlessBlocked.content[0]?.text ?? "", /not approved/i);

			// Interactive UI must prompt even when ctx.isProjectTrusted() === true, and flag shadowed built-ins
			const confirmMessages: string[] = [];
			const uiDenied = await subagent.execute(
				"2",
				{ agent: "research", task: "run", agentScope: "both" },
				undefined,
				undefined,
				makeCtx(tmp, {
					hasUI: true,
					isProjectTrusted: () => true,
					ui: {
						confirm: async (_title, message) => {
							confirmMessages.push(message);
							return false;
						},
						notify: () => {},
						theme: THEME,
					},
				}),
			);
			assert.equal(confirmMessages.length, 1);
			assert.match(confirmMessages[0]!, /shadows built-in\/user agent/);
			assert.equal(uiDenied.isError, true);

			// Unrecognized agentScope must fail closed rather than loading project agents
			const badScope = await subagent.execute(
				"2b",
				{ agent: "custom", task: "run", agentScope: "all" as any },
				undefined,
				undefined,
				makeCtx(tmp, { hasUI: false, isProjectTrusted: () => true }),
			);
			assert.equal(badScope.isError, true);

			// Chain step limit enforced with direct isError
			const tooLongChain = Array.from({ length: 9 }, () => ({ agent: "research", task: "step" }));
			const chainBlocked = await subagent.execute("3", { chain: tooLongChain }, undefined, undefined, makeCtx(tmp));
			assert.equal(chainBlocked.isError, true);
			assert.match(chainBlocked.content[0]?.text ?? "", /Too many chain steps/i);
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("renders streaming/incomplete calls safely, respects context.keyHint, and avoids stale stopReason", () => {
		// Streaming incomplete args must not throw
		const callText = renderSubagentCall({ chain: [{ agent: "research" } as any] }, THEME);
		assert.match(callText.text, /research/);
		assert.equal(
			formatToolCall("custom", undefined as any, (_c, t) => t),
			"custom {}",
		);
		assert.equal(
			formatToolCall("read", undefined as any, (_c, t) => t),
			"read ...",
		);

		const failed: SingleResult = {
			...createResult("worker", "do work", "failed"),
			stopReason: "toolUse",
			stderr: "boom on stderr",
		};
		const rendered = renderSubagentResult(
			{ content: [{ type: "text", text: "fail" }], details: { mode: "single", results: [failed], isError: true } },
			false,
			THEME,
			{ keyHint: (_id, desc) => `ctrl+o ${desc}` },
		);
		assert.doesNotMatch((rendered as any).text, /\[toolUse\]/);
		assert.match((rendered as any).text, /\[failed\]/);
		assert.match((rendered as any).text, /boom on stderr/);

		const chainRendered = renderSubagentResult(
			{
				content: [{ type: "text", text: "ok" }],
				details: { mode: "chain", results: [createResult("research", "a", "completed", { step: 1 })], isError: false },
			},
			false,
			THEME,
			{ keyHint: (_id, desc) => `alt+o ${desc}` },
		);
		assert.match((chainRendered as any).text, /\(alt\+o to expand\)/);
	});
});
