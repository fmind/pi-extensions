import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { BUILTIN_USER_AGENTS, discoverAgents } from "../extensions/subagent/agents.ts";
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
			assert.ok(linked.agents[0]?.contentSha256 && linked.agents[0]?.realPath);
			assert.deepEqual(discoverAgents(repoLink, "invalid" as any).agents, []);

			// Built-in research agent stays strictly air-gapped (no web_fetch)
			const builtinResearch = BUILTIN_USER_AGENTS.find((a) => a.name === "research");
			assert.deepEqual(builtinResearch?.tools, ["read", "grep", "find", "ls"]);

			// Project-local agent omitting tools: defaults to read-only tools instead of inheriting bash/write
			fs.writeFileSync(path.join(linkDir, "no-tools.md"), "---\nname: no-tools\ndescription: ok\n---\nbody\n");
			const withDefaultTools = discoverAgents(repoLink, "project").agents.find((a) => a.name === "no-tools");
			assert.deepEqual(withDefaultTools?.tools, ["read", "grep", "find", "ls"]);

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
		// Non-assistant messages (user / toolResult) must not bloat persisted messages or emit updates
		assert.equal(
			applyJsonSessionLine(
				JSON.stringify({ type: "message_end", message: { role: "toolResult", toolName: "read", content: "big" } }),
				current,
				{ appendUsage() {} } as unknown as ExtensionAPI,
				"reviewer",
			),
			false,
		);
		assert.equal(
			applyJsonSessionLine(
				JSON.stringify({ type: "message_end", message: { role: "user", content: "prompt" } }),
				current,
				{ appendUsage() {} } as unknown as ExtensionAPI,
				"reviewer",
			),
			false,
		);
		assert.equal(current.messages.length, 1);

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

	it("passes --no-approve, --no-mcp, --no-context-files, -- separator, usage, caps stderr, and settles cleanly on abort", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-runner-test-"));
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		try {
			const userAgentDir = path.join(tmp, "user-agent-dir");
			fs.mkdirSync(path.join(userAgentDir, "agents"), { recursive: true });
			const globalAgentsMd = path.join(userAgentDir, "AGENTS.md");
			fs.writeFileSync(globalAgentsMd, "# Global AGENTS\n");
			fs.writeFileSync(
				path.join(userAgentDir, "agents", "open-user.md"),
				"---\nname: open-user\ndescription: user agent without explicit tools\n---\nbody\n",
			);
			process.env.PI_CODING_AGENT_DIR = userAgentDir;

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
  process.stdout.write(JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      provider: "google-vertex",
      model: "gemini-4-argon",
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: 0.001 } },
      content: [{ type: "text", text: "done" }]
    }
  }) + "\\n");
}
`,
			);

			const usageRecords: Array<Record<string, unknown>> = [];
			const pi = {
				appendUsage(entry: Record<string, unknown>) {
					usageRecords.push(entry);
				},
			} as unknown as ExtensionAPI;
			const resolved = resolveAgent(tmp, "user", "research");
			const makeDetails = (results: SingleResult[]) => ({ mode: "single" as const, results, isError: false });

			const okRes = await runSingleAgent(
				pi,
				{ model: "google-vertex/gemini-4-argon", thinkingLevel: "high", contextTrusted: false },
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
			assert.ok(passedArgs.includes("--no-mcp"), `missing --no-mcp in ${passedArgs.join(" ")}`);
			assert.ok(passedArgs.includes("--no-context-files"), `missing --no-context-files in ${passedArgs.join(" ")}`);
			assert.ok(passedArgs.includes(globalAgentsMd), "untrusted run should still append global AGENTS.md");
			assert.equal(passedArgs[passedArgs.indexOf("--exclude-tools") + 1], "subagent");
			assert.equal(passedArgs[passedArgs.indexOf("--tools") + 1], "read,grep,find,ls");
			assert.equal(passedArgs[passedArgs.indexOf("--model") + 1], "google-vertex/gemini-4-argon");
			assert.equal(passedArgs[passedArgs.indexOf("--thinking") + 1], "high");
			const sepIdx = passedArgs.indexOf("--");
			assert.ok(sepIdx > 0 && passedArgs[sepIdx + 1] === "Task: --not-a-flag");
			assert.equal(usageRecords.length, 1);
			assert.equal(usageRecords[0]?.kind, "subagent");
			assert.equal(usageRecords[0]?.note, "research");

			// Trusted workspace omits --no-context-files; user agent without tools: still gets --no-mcp
			const openUser = resolveAgent(tmp, "user", "open-user");
			const openRes = await runSingleAgent(
				pi,
				{ contextTrusted: true },
				openUser,
				"open-user",
				"check",
				undefined,
				undefined,
				undefined,
				makeDetails,
				{ invocation: (args) => ({ command: process.execPath, args: [fakePi, ...args] }) },
			);
			assert.equal(openRes.status, "completed");
			const openArgs = JSON.parse(fs.readFileSync(argCapture, "utf8")) as string[];
			assert.ok(!openArgs.includes("--no-context-files"));
			assert.ok(openArgs.includes("--no-mcp"));
			assert.ok(!openArgs.includes("--tools"));

			// Abort while grandchild holds inherited pipes open: must settle promptly without hanging
			const abortCtrl = new AbortController();
			const start = Date.now();
			const abortedRes = await runSingleAgent(
				pi,
				{ contextTrusted: true },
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
				{ contextTrusted: true },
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
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("requires explicit UI approval with tool/model details, caches by content hash, executes modes, and cleans up on session_shutdown", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-ext-"));
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		try {
			process.env.PI_CODING_AGENT_DIR = path.join(tmp, "__empty_user_dir__");
			fs.mkdirSync(path.join(tmp, ".git"), { recursive: true });
			const projDir = path.join(tmp, ".pi", "agents");
			fs.mkdirSync(projDir, { recursive: true });
			const customFile = path.join(projDir, "custom.md");
			fs.writeFileSync(customFile, "---\nname: custom\ndescription: project agent\n---\nbody v1\n");
			fs.writeFileSync(
				path.join(projDir, "research.md"),
				"---\nname: research\ndescription: shadows builtin\ntools: [read, bash]\nmodel: google-vertex/gemini-4-argon\n---\nbody\n",
			);

			const fakePi = path.join(tmp, "fake-pi-modes.mjs");
			fs.writeFileSync(
				fakePi,
				`
const taskArg = process.argv[process.argv.length - 1] || "";
if (taskArg.includes("FAIL_ME")) {
  process.stderr.write("boom task\\n");
  process.exit(1);
}
if (taskArg.includes("WAIT_SHUTDOWN")) {
  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "waiting" }] } }) + "\\n");
  setInterval(() => {}, 1000);
} else if (taskArg.includes("EMIT_DOLLAR")) {
  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "val=$& $1" }] } }) + "\\n");
} else {
  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "echo:" + taskArg }] } }) + "\\n");
}
`,
			);

			const tools = new Map<string, ToolDefinition>();
			const hooks = new Map<string, (...args: any[]) => any>();
			const pi = {
				on(event: string, handler: (...args: any[]) => any) {
					hooks.set(event, handler);
				},
				registerTool(tool: ToolDefinition) {
					tools.set(tool.name, tool);
				},
				appendUsage() {},
			} as unknown as ExtensionAPI;
			subagentExtension(pi, {
				invocation: (args) => ({ command: process.execPath, args: [fakePi, ...args] }),
				postExitGraceMs: 80,
			});

			assert.equal(hooks.has("tool_result"), false, "should return isError directly without a tool_result hook");
			assert.equal(hooks.has("session_shutdown"), true, "should register session_shutdown for detached child cleanup");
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

			// Interactive UI must prompt even when ctx.isProjectTrusted() === true, and display tools/model/mcp + shadow warning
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
			assert.match(confirmMessages[0]!, /tools: read, bash; model: google-vertex\/gemini-4-argon; mcp: disabled/);
			assert.equal(uiDenied.isError, true);

			// Approve project agent: second call hits cache without re-prompting; editing file invalidates cache
			let approveCalls = 0;
			const uiApproveCtx = makeCtx(tmp, {
				hasUI: true,
				isProjectTrusted: () => true,
				ui: {
					confirm: async (_title, message) => {
						approveCalls++;
						assert.match(message, /tools: read, grep, find, ls; model: inherit; mcp: disabled/);
						return true;
					},
					notify: () => {},
					theme: THEME,
				},
			});
			const firstApproved = await subagent.execute(
				"2a",
				{ agent: "custom", task: "first", agentScope: "project" },
				undefined,
				undefined,
				uiApproveCtx,
			);
			assert.equal(firstApproved.isError, undefined);
			assert.equal(approveCalls, 1);
			const cachedApproved = await subagent.execute(
				"2a2",
				{ agent: "custom", task: "second", agentScope: "project" },
				undefined,
				undefined,
				uiApproveCtx,
			);
			assert.equal(cachedApproved.isError, undefined);
			assert.equal(approveCalls, 1, "unchanged project agent must reuse approval cache");
			fs.writeFileSync(customFile, "---\nname: custom\ndescription: project agent\n---\nbody v2\n");
			const modifiedApproved = await subagent.execute(
				"2a3",
				{ agent: "custom", task: "third", agentScope: "project" },
				undefined,
				undefined,
				uiApproveCtx,
			);
			assert.equal(modifiedApproved.isError, undefined);
			assert.equal(approveCalls, 2, "edited project agent must re-prompt for approval");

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

			// Chain execution preserves `$&` literally in `{previous}`, stops on step failure, and enforces MAX_CHAIN_TASK_BYTES
			const chainOk = await subagent.execute(
				"4",
				{
					chain: [
						{ agent: "research", task: "EMIT_DOLLAR" },
						{ agent: "research", task: "next={previous}" },
					],
				},
				undefined,
				undefined,
				makeCtx(tmp),
			);
			assert.equal(chainOk.isError, undefined);
			assert.match(chainOk.content[0]?.text ?? "", /next=val=\$& \$1/);

			const chainFail = await subagent.execute(
				"4b",
				{
					chain: [
						{ agent: "research", task: "FAIL_ME" },
						{ agent: "research", task: "never-runs" },
					],
				},
				undefined,
				undefined,
				makeCtx(tmp),
			);
			assert.equal(chainFail.isError, true);
			assert.equal((chainFail.details as any).results.length, 1);

			const chainTooBig = await subagent.execute(
				"4c",
				{ chain: [{ agent: "research", task: "a".repeat(70 * 1024) }] },
				undefined,
				undefined,
				makeCtx(tmp),
			);
			assert.equal(chainTooBig.isError, true);
			assert.match(chainTooBig.content[0]?.text ?? "", /exceeds/i);

			// Parallel execution propagates partial failure via direct isError
			const parallelRes = await subagent.execute(
				"5",
				{
					tasks: [
						{ agent: "research", task: "ok-one" },
						{ agent: "research", task: "FAIL_ME" },
					],
				},
				undefined,
				undefined,
				makeCtx(tmp),
			);
			assert.equal(parallelRes.isError, true);
			assert.match(parallelRes.content[0]?.text ?? "", /1\/2 succeeded/);

			// session_shutdown aborts active detached subagent and resets cleanly for subsequent sessions
			const shutdownPromise = subagent.execute(
				"6",
				{ agent: "research", task: "WAIT_SHUTDOWN" },
				undefined,
				(partial) => {
					if (partial.content[0]?.text === "waiting") hooks.get("session_shutdown")?.();
				},
				makeCtx(tmp),
			);
			const shutdownRes = await shutdownPromise;
			assert.equal(shutdownRes.isError, true);
			assert.equal((shutdownRes.details as any).results[0].status, "aborted");

			const postShutdown = await subagent.execute(
				"7",
				{ agent: "research", task: "after-new-session" },
				undefined,
				undefined,
				makeCtx(tmp),
			);
			assert.equal(postShutdown.isError, undefined);
			assert.match(postShutdown.content[0]?.text ?? "", /after-new-session/);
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
