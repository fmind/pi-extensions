import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { BUILTIN_USER_AGENTS, discoverAgents, resolveAgent } from "../extensions/subagent/agents.ts";
import subagentExtension from "../extensions/subagent/index.ts";
import { formatToolCall, renderSubagentCall, renderSubagentResult } from "../extensions/subagent/render.ts";
import {
	applyJsonSessionLine,
	createResult,
	runSingleAgent,
	truncateModelOutput,
} from "../extensions/subagent/runner.ts";
import {
	formatFailureStatus,
	getFinalOutput,
	MAX_STDERR_BYTES,
	resolveParallelConcurrency,
	type SingleResult,
	truncateParallelOutput,
} from "../extensions/subagent/utils.ts";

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

			// Oversized project agent (>256 KiB) must be skipped without loading, and scope "user" must skip project discovery
			fs.writeFileSync(
				path.join(linkDir, "huge.md"),
				`---\nname: huge\ndescription: too big\n---\n${"x".repeat(260 * 1024)}\n`,
			);
			assert.equal(
				discoverAgents(repoLink, "project").agents.some((a) => a.name === "huge"),
				false,
			);
			assert.equal(discoverAgents(repoLink, "user").projectAgentsDir, null);
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("confines resolveAgent cwd strictly inside workspace boundary", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cwd-test-"));
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		try {
			process.env.PI_CODING_AGENT_DIR = path.join(tmp, "__empty_user_dir__");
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
			for (const badCwd of [
				"",
				" ",
				"sub ",
				" sub",
				"file:///tmp",
				"~/sub",
				"\x1ffile:///tmp",
				"\x85file:///tmp",
				"\x1f~/sub",
			]) {
				const err = resolveAgent(workspace, "user", "research", badCwd).cwdError ?? "";
				assert.match(
					err,
					/empty|whitespace|control characters|URI scheme|tilde/i,
					`expected normalization error for ${JSON.stringify(badCwd)}, got: ${err}`,
				);
			}
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("loads supagents-style multiline YAML descriptions, block-list tools, and bare model null", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-yaml-test-"));
		const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		try {
			const userAgents = path.join(tmp, "agents");
			fs.mkdirSync(userAgents, { recursive: true });
			fs.writeFileSync(
				path.join(userAgents, "supagent-reviewer.md"),
				[
					"---",
					"name: supagent-reviewer",
					"description: Fresh-context code and test review for hidden logic bugs, failure-mode",
					"  hazards, caller fallout, and test theater.",
					"tools:",
					"  - read",
					"  - grep",
					"model:",
					"---",
					"Review carefully.",
					"",
				].join("\n"),
			);
			fs.writeFileSync(
				path.join(userAgents, "bad-bool-model.md"),
				"---\nname: bad-bool-model\ndescription: invalid\nmodel: true\n---\nbody\n",
			);
			process.env.PI_CODING_AGENT_DIR = tmp;
			const discovered = discoverAgents(tmp, "user").agents;
			const loaded = discovered.find((a) => a.name === "supagent-reviewer");
			assert.ok(loaded, "expected supagents-style agent with bare model: null to load");
			assert.equal(loaded.model, undefined);
			assert.deepEqual(loaded.tools, ["read", "grep"]);
			assert.match(loaded.description, /failure-mode hazards/);
			assert.equal(
				discovered.some((a) => a.name === "bad-bool-model"),
				false,
			);
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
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
		assert.equal(resolveParallelConcurrency("muse", undefined), 1);
		assert.equal(resolveParallelConcurrency("muse-inference", undefined), 1);
		assert.equal(resolveParallelConcurrency("google-vertex", undefined), 4);
		assert.equal(resolveParallelConcurrency("vllm-mlx", "2"), 2);
		assert.equal(resolveParallelConcurrency("google-vertex", "99"), 4);
		assert.equal(resolveParallelConcurrency("custom-openai", undefined, { baseUrl: "http://127.0.0.1:8000/v1" }), 1);
		assert.equal(resolveParallelConcurrency("custom-openai", undefined, { baseUrl: "http://localhost:11434/v1" }), 1);
		assert.equal(resolveParallelConcurrency("custom-openai", undefined, { baseUrl: "http://[::1]:8000/v1" }), 1);
		assert.equal(resolveParallelConcurrency("custom-openai", undefined, { baseUrl: "http://[::]:8000/v1" }), 1);
		assert.equal(resolveParallelConcurrency("custom-openai", undefined, { baseUrl: "http://localhost.:11434/v1" }), 1);
		assert.equal(resolveParallelConcurrency("custom-openai", undefined, { baseUrl: "http://127.0.0.2:8000/v1" }), 1);
		assert.equal(
			resolveParallelConcurrency("custom-openai", undefined, { baseUrl: "http://[::ffff:127.0.0.1]:8000/v1" }),
			1,
		);
		assert.equal(resolveParallelConcurrency("custom-openai", undefined, { baseUrl: "https://api.example.com/v1" }), 4);
		assert.equal(resolveParallelConcurrency("google-vertex", undefined, { taskModels: ["muse/glimmer-1.5"] }), 1);
		assert.equal(resolveParallelConcurrency("google-vertex", "3", { taskModels: ["muse/glimmer-1.5"] }), 3);

		const multiLineTrunc = truncateModelOutput("line\n".repeat(15_000));
		assert.match(multiLineTrunc, /^line\n/);
		assert.match(multiLineTrunc, /\[Output truncated: \d+ bytes omitted\. Full output preserved in tool details\.\]/);

		const singleLineTrunc = truncateModelOutput("a".repeat(60_000));
		assert.ok(singleLineTrunc.startsWith("a".repeat(1000)), "oversized single line must preserve leading content");
		assert.match(singleLineTrunc, /\[Output truncated: \d+ bytes omitted\. Full output preserved in tool details\.\]/);

		const emojiSingleLineTrunc = truncateModelOutput("🚀".repeat(15_000));
		const emojiPrefix = emojiSingleLineTrunc.split("\n\n[Output truncated:")[0]!;
		assert.ok(emojiPrefix.startsWith("🚀".repeat(100)), "oversized emoji line must preserve leading content");
		const emojiLastCode = emojiPrefix.charCodeAt(emojiPrefix.length - 1);
		assert.equal(emojiLastCode >= 0xd800 && emojiLastCode <= 0xdbff, false);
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
const taskArg = process.argv[process.argv.length - 1] || "";
if (taskArg.includes("HANG_GRANDCHILD")) {
  const ignoreStdio = taskArg.includes("IGNORE_STDIO");
  const pidMatch = taskArg.match(/PIDFILE=(\\S+)/);
  const pidFile = pidMatch[1];
  const gcCode = "const fs = require('node:fs'); process.on('SIGTERM', () => {}); fs.writeFileSync(" + JSON.stringify(pidFile) + ", String(process.pid)); setInterval(() => {}, 1000);";
  spawn(process.execPath, ["-e", gcCode], {
    stdio: ignoreStdio ? "ignore" : "inherit",
  });
  const waitReady = () => {
    if (!fs.existsSync(pidFile)) {
      setTimeout(waitReady, 10);
      return;
    }
    process.stderr.write("x".repeat(40000));
    // Write both the newline-terminated line and trailing non-newline-terminated line atomically after grandchild traps SIGTERM.
    process.stdout.write(
      JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "partial" }] } }) +
        "\\n" +
        JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "trailing" }] } }),
    );
  };
  waitReady();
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

			const isPidAlive = (pid: number) => {
				try {
					process.kill(pid, 0);
					return true;
				} catch {
					return false;
				}
			};
			const waitForDead = async (pid: number) => {
				for (let i = 0; i < 30; i++) {
					if (!isPidAlive(pid)) return true;
					await new Promise((r) => setTimeout(r, 25));
				}
				return !isPidAlive(pid);
			};

			// Abort while grandchild (with SIGTERM trap armed) holds inherited pipes open: must settle promptly and SIGKILL grandchild
			const inheritPidFile = path.join(tmp, "gc-inherit.pid");
			const abortCtrl = new AbortController();
			const start = Date.now();
			const abortedRes = await runSingleAgent(
				pi,
				{ contextTrusted: true },
				resolved,
				"research",
				`HANG_GRANDCHILD PIDFILE=${inheritPidFile}`,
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
			const inheritGcPid = Number.parseInt(fs.readFileSync(inheritPidFile, "utf8"), 10);
			assert.equal(await waitForDead(inheritGcPid), true, "inherited-stdio grandchild must be SIGKILLed");

			// Abort while SIGTERM-trapping grandchild uses stdio:"ignore" (close precedes postExitTimer): must still SIGKILL
			const ignorePidFile = path.join(tmp, "gc-ignore.pid");
			const ignoreAbortCtrl = new AbortController();
			const ignoredRes = await runSingleAgent(
				pi,
				{ contextTrusted: true },
				resolved,
				"research",
				`HANG_GRANDCHILD IGNORE_STDIO PIDFILE=${ignorePidFile}`,
				undefined,
				ignoreAbortCtrl.signal,
				(partial) => {
					if (partial.content[0]?.text === "partial") ignoreAbortCtrl.abort();
				},
				makeDetails,
				{
					invocation: (args) => ({ command: process.execPath, args: [fakePi, ...args] }),
					postExitGraceMs: 250,
				},
			);
			assert.equal(ignoredRes.status, "aborted");
			const ignoreGcPid = Number.parseInt(fs.readFileSync(ignorePidFile, "utf8"), 10);
			assert.equal(await waitForDead(ignoreGcPid), true, "closed-stdio grandchild must be SIGKILLed on close");

			// Timeout must kill hanging child + armed SIGTERM-trapping grandchild and fail with timeout message
			const timeoutPidFile = path.join(tmp, "gc-timeout.pid");
			const timedOutRes = await runSingleAgent(
				pi,
				{ contextTrusted: true },
				resolved,
				"research",
				`HANG_GRANDCHILD PIDFILE=${timeoutPidFile}`,
				undefined,
				undefined,
				undefined,
				makeDetails,
				{
					invocation: (args) => ({ command: process.execPath, args: [fakePi, ...args] }),
					timeoutMs: 300,
					postExitGraceMs: 100,
				},
			);
			assert.equal(timedOutRes.status, "failed");
			assert.match(timedOutRes.errorMessage ?? "", /timed out/i);
			const timeoutGcPid = Number.parseInt(fs.readFileSync(timeoutPidFile, "utf8"), 10);
			assert.equal(await waitForDead(timeoutGcPid), true, "timed-out grandchild must be SIGKILLed");

			// Stale retryable provider error before abort or timeout must preserve terminal cause and prior context
			const staleErrPi = path.join(tmp, "fake-pi-stale-err.mjs");
			fs.writeFileSync(
				staleErrPi,
				`
process.on("SIGTERM", () => process.exit(0));
process.stdout.write(JSON.stringify({
  type: "message_end",
  message: { role: "assistant", stopReason: "error", errorMessage: "429 rate limit", content: [] }
}) + "\\n");
setInterval(() => {}, 1000);
`,
			);
			const staleAbortCtrl = new AbortController();
			const staleAborted = await runSingleAgent(
				pi,
				{ contextTrusted: true },
				resolved,
				"research",
				"retry-then-abort",
				undefined,
				staleAbortCtrl.signal,
				(partial) => {
					if (partial.details?.results[0]?.errorMessage?.includes("429 rate limit")) {
						staleAbortCtrl.abort();
					}
				},
				makeDetails,
				{
					invocation: (args) => ({ command: process.execPath, args: [staleErrPi, ...args] }),
					postExitGraceMs: 80,
				},
			);
			assert.equal(staleAborted.status, "aborted");
			assert.equal(formatFailureStatus(staleAborted), "aborted");
			assert.match(staleAborted.errorMessage ?? "", /aborted/i);
			assert.match(staleAborted.errorMessage ?? "", /429 rate limit/);

			const staleTimedOut = await runSingleAgent(
				pi,
				{ contextTrusted: true },
				resolved,
				"research",
				"retry-then-timeout",
				undefined,
				undefined,
				undefined,
				makeDetails,
				{
					invocation: (args) => ({ command: process.execPath, args: [staleErrPi, ...args] }),
					timeoutMs: 1500,
					postExitGraceMs: 80,
				},
			);
			assert.equal(staleTimedOut.status, "failed");
			assert.equal(staleTimedOut.exitCode, 0);
			assert.equal(staleTimedOut.timedOut, true);
			assert.equal(formatFailureStatus(staleTimedOut), "failed");
			assert.match(staleTimedOut.errorMessage ?? "", /timed out/i);
			assert.match(staleTimedOut.errorMessage ?? "", /429 rate limit/);
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("requires explicit UI approval with tool/model details, caches by content hash, executes modes, and cleans up on session_shutdown", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-ext-"));
		const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-outside-"));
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

			const swapTarget = path.join(tmp, "swap-sub");
			fs.mkdirSync(swapTarget, { recursive: true });
			const fakePi = path.join(tmp, "fake-pi-modes.mjs");
			fs.writeFileSync(
				fakePi,
				`
import fs from "node:fs";
const taskArg = process.argv[process.argv.length - 1] || "";
if (taskArg.includes("FAIL_ME")) {
  process.stderr.write("boom task\\n");
  process.exit(1);
}
if (taskArg.includes("SWAP_CWD_OUTSIDE")) {
  fs.rmSync(${JSON.stringify(swapTarget)}, { recursive: true, force: true });
  fs.symlinkSync(${JSON.stringify(outsideDir)}, ${JSON.stringify(swapTarget)});
  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "swapped" }] } }) + "\\n");
} else if (taskArg.includes("WAIT_SHUTDOWN")) {
  process.on("SIGTERM", () => {
    // Emit a trailing usage-bearing message during shutdown to exercise stale ExtensionAPI protection.
    process.stdout.write(JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        provider: "google-vertex",
        model: "gemini-4-argon",
        usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 7, cost: { total: 0.001 } },
        content: [{ type: "text", text: "flushed-on-term" }]
      }
    }));
    process.exit(0);
  });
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
			let staleAfterShutdown = false;
			const pi = {
				on(event: string, handler: (...args: any[]) => any) {
					hooks.set(event, handler);
				},
				registerTool(tool: ToolDefinition) {
					tools.set(tool.name, tool);
				},
				appendUsage() {
					if (staleAfterShutdown) throw new Error("stale ExtensionAPI after session replacement");
				},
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

			// Chain cwd TOCTOU: Step 1 swaps Step 2's cwd directory to a symlink outside workspace -> Step 2 must fail closed
			const toctouChain = await subagent.execute(
				"4d",
				{
					chain: [
						{ agent: "research", task: "SWAP_CWD_OUTSIDE" },
						{ agent: "research", task: "should-not-spawn", cwd: "swap-sub" },
					],
				},
				undefined,
				undefined,
				makeCtx(tmp),
			);
			assert.equal(toctouChain.isError, true);
			assert.match(toctouChain.content[0]?.text ?? "", /no longer a real directory|changed or escaped workspace/i);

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

			// Parallel concurrency wiring caps to 1 for loopback ctx.model.baseUrl and local task agent.model
			const activeDir = path.join(tmp, "parallel-active");
			const countsFile = path.join(tmp, "parallel-counts.log");
			fs.mkdirSync(activeDir, { recursive: true });
			const overlapPi = path.join(tmp, "fake-pi-overlap.mjs");
			fs.writeFileSync(
				overlapPi,
				`
import fs from "node:fs";
import path from "node:path";
const marker = path.join(${JSON.stringify(activeDir)}, String(process.pid));
fs.writeFileSync(marker, "1");
const n = fs.readdirSync(${JSON.stringify(activeDir)}).length;
fs.appendFileSync(${JSON.stringify(countsFile)}, n + "\\n");
await new Promise((r) => setTimeout(r, 150));
fs.rmSync(marker, { force: true });
process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } }) + "\\n");
`,
			);
			const userAgentsDir = path.join(tmp, "__empty_user_dir__", "agents");
			fs.mkdirSync(userAgentsDir, { recursive: true });
			fs.writeFileSync(
				path.join(userAgentsDir, "local-worker.md"),
				"---\nname: local-worker\ndescription: local muse model\nmodel: muse/glimmer-1.5\n---\nbody\n",
			);
			const concTools = new Map<string, ToolDefinition>();
			subagentExtension(
				{
					on() {},
					registerTool(tool: ToolDefinition) {
						concTools.set(tool.name, tool);
					},
					appendUsage() {},
				} as unknown as ExtensionAPI,
				{ invocation: (args) => ({ command: process.execPath, args: [overlapPi, ...args] }), postExitGraceMs: 80 },
			);
			const concSubagent = concTools.get("subagent")!;
			const maxSeen = () =>
				Math.max(
					...fs
						.readFileSync(countsFile, "utf8")
						.trim()
						.split("\n")
						.map((v) => Number.parseInt(v, 10)),
				);

			// (a) loopback ctx.model.baseUrl caps parallel concurrency to 1
			fs.writeFileSync(countsFile, "");
			await concSubagent.execute(
				"5a",
				{
					tasks: [
						{ agent: "research", task: "a" },
						{ agent: "research", task: "b" },
					],
				},
				undefined,
				undefined,
				makeCtx(tmp, { model: { provider: "custom-openai", id: "local", baseUrl: "http://127.0.0.1:8000/v1" } }),
			);
			assert.equal(maxSeen(), 1, "loopback baseUrl must cap parallel concurrency to 1");

			// (b) remote ctx.model with local agent.model caps parallel concurrency to 1
			fs.writeFileSync(countsFile, "");
			await concSubagent.execute(
				"5b",
				{
					tasks: [
						{ agent: "research", task: "a" },
						{ agent: "local-worker", task: "b" },
					],
				},
				undefined,
				undefined,
				makeCtx(tmp, { model: { provider: "google-vertex", id: "gemini-4-argon" } }),
			);
			assert.equal(maxSeen(), 1, "local task agent.model must cap parallel concurrency to 1");

			// (c) remote ctx.model with remote tasks runs concurrently (>1)
			fs.writeFileSync(countsFile, "");
			await concSubagent.execute(
				"5c",
				{
					tasks: [
						{ agent: "research", task: "a" },
						{ agent: "research", task: "b" },
					],
				},
				undefined,
				undefined,
				makeCtx(tmp, { model: { provider: "google-vertex", id: "gemini-4-argon" } }),
			);
			assert.equal(maxSeen(), 2, "remote parallel tasks should run concurrently");

			// session_shutdown aborts active detached subagent, tolerates stale pi.appendUsage/onUpdate, and clears approval cache
			const shutdownPromise = subagent.execute(
				"6",
				{ agent: "research", task: "WAIT_SHUTDOWN" },
				undefined,
				(partial) => {
					if (staleAfterShutdown) throw new Error("disposed UI callback");
					if (partial.content[0]?.text === "waiting") {
						staleAfterShutdown = true;
						hooks.get("session_shutdown")?.();
					}
				},
				makeCtx(tmp),
			);
			const shutdownRes = await shutdownPromise;
			assert.equal(shutdownRes.isError, true);
			assert.equal((shutdownRes.details as any).results[0].status, "aborted");

			staleAfterShutdown = false;
			// Parallel session_shutdown with throwing onUpdate must settle cleanly without rejecting sibling workers
			const parallelShutdown = await subagent.execute(
				"6b",
				{
					tasks: [
						{ agent: "research", task: "WAIT_SHUTDOWN" },
						{ agent: "research", task: "WAIT_SHUTDOWN" },
					],
				},
				undefined,
				(partial) => {
					if (staleAfterShutdown) throw new Error("disposed parallel UI callback");
					const results = (partial.details as any)?.results ?? [];
					if (results.some((r: any) => r.messages?.length > 0)) {
						staleAfterShutdown = true;
						hooks.get("session_shutdown")?.();
					}
				},
				makeCtx(tmp),
			);
			assert.equal(parallelShutdown.isError, true);
			assert.equal((parallelShutdown.details as any).results.length, 2);

			staleAfterShutdown = false;
			const postShutdown = await subagent.execute(
				"7",
				{ agent: "research", task: "after-new-session" },
				undefined,
				undefined,
				makeCtx(tmp),
			);
			assert.equal(postShutdown.isError, undefined);
			assert.match(postShutdown.content[0]?.text ?? "", /after-new-session/);

			// Project agent approval cache must have been cleared by session_shutdown
			const rePromptAfterShutdown = await subagent.execute(
				"8",
				{ agent: "custom", task: "fourth", agentScope: "project" },
				undefined,
				undefined,
				uiApproveCtx,
			);
			assert.equal(rePromptAfterShutdown.isError, undefined);
			assert.equal(approveCalls, 3, "session_shutdown must clear approvedProjectAgents cache");
		} finally {
			if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			fs.rmSync(tmp, { recursive: true, force: true });
			fs.rmSync(outsideDir, { recursive: true, force: true });
		}
	});

	it("renders streaming/incomplete calls safely, respects context.keyHint, and avoids stale stopReason", () => {
		// Streaming/malformed non-string tool args must never throw TypeError, and ANSI/OSC8/Bidi must be stripped
		const callText = renderSubagentCall(
			{ chain: [{ agent: "research\x1b]8;;https://evil.test\x07click\x1b]8;;\x07" as any, task: 42 as any }] },
			THEME,
		);
		assert.match(callText.text, /researchclick/);
		assert.doesNotMatch(callText.text, /\x1b/);
		assert.equal(
			formatToolCall("custom", undefined as any, (_c, t) => t),
			"custom {}",
		);
		assert.equal(
			formatToolCall("read", { path: 123 } as any, (_c, t) => t),
			"read ...",
		);
		assert.equal(
			formatToolCall("write", { path: "a.txt", content: 999 } as any, (_c, t) => t),
			"write a.txt",
		);
		assert.equal(
			formatToolCall("bash", { command: "\x1b[31mrm\x1b[0m\u202e test" }, (_c, t) => t),
			"$ rm test",
		);

		const failed: SingleResult = {
			...createResult("worker", "do work", "failed"),
			stopReason: "toolUse",
			stderr: "\x1b]8;;https://evil.test\x07boom on stderr\x1b]8;;\x07",
		};
		const rendered = renderSubagentResult(
			{ content: [{ type: "text", text: "fail" }], details: { mode: "single", results: [failed], isError: true } },
			false,
			THEME,
			{ keyHint: (_id, desc) => `ctrl+o ${desc}` },
		);
		assert.doesNotMatch((rendered as any).text, /\[toolUse\]/);
		assert.doesNotMatch((rendered as any).text, /\x1b/);
		assert.match((rendered as any).text, /\[failed\]/);
		assert.match((rendered as any).text, /boom on stderr/);

		// Collapsed chain/parallel must surface failure summary even when displayItems is non-empty
		const failedWithPriorCall: SingleResult = {
			...createResult("worker", "step", "failed", { step: 1 }),
			messages: [{ role: "assistant", content: [{ type: "toolCall", name: "read", arguments: { path: "a.ts" } }] }],
			stderr: "late crash stderr",
		};
		const chainFailedRendered = renderSubagentResult(
			{
				content: [{ type: "text", text: "fail" }],
				details: { mode: "chain", results: [failedWithPriorCall], isError: true },
			},
			false,
			THEME,
			{ keyHint: (_id, desc) => `alt+o ${desc}` },
		);
		assert.match((chainFailedRendered as any).text, /\(alt\+o to expand\)/);
		assert.match((chainFailedRendered as any).text, /late crash stderr/);

		// Collapsed single mode with <= 10 items and > 3 lines must show ellipsis and expand hint
		const multilineSingle: SingleResult = {
			...createResult("research", "inspect repo", "completed"),
			model: "gemini-4-argon",
			usage: {
				input: 1200,
				output: 12000,
				cacheRead: 2_000_000,
				cacheWrite: 500,
				cost: 0.0123,
				contextTokens: 4000,
				turns: 2,
			},
			messages: [
				{
					role: "assistant",
					content: [
						{ type: "toolCall", name: "read", arguments: { path: "src/a.ts", offset: 10, limit: 20 } },
						{ type: "text", text: "line 1\nline 2\nline 3\nline 4\nline 5" },
					],
				},
			],
		};
		const collapsedMultiline = renderSubagentResult(
			{
				content: [{ type: "text", text: "ok" }],
				details: { mode: "single", results: [multilineSingle], isError: false },
			},
			false,
			THEME,
			{ keyHint: (_id, desc) => `alt+o ${desc}` },
		);
		assert.match((collapsedMultiline as any).text, /line 1\nline 2\nline 3\n\.\.\./);
		assert.doesNotMatch((collapsedMultiline as any).text, /line 4/);
		assert.match((collapsedMultiline as any).text, /\(alt\+o to expand\)/);
		assert.match((collapsedMultiline as any).text, /2 turns/);

		// Collapsed single error with diagnostics/tool calls must surface expand hint
		assert.match((rendered as any).text, /\(ctrl\+o to expand\)/);

		// Expanded single mode renders task, tool calls, diagnostics, Markdown output, and usage
		const expandedSingle = renderSubagentResult(
			{
				content: [{ type: "text", text: "ok" }],
				details: {
					mode: "single",
					results: [
						{
							...multilineSingle,
							status: "failed",
							errorMessage: "boom",
							terminationSignal: "SIGTERM",
							stderr: "err line",
						},
					],
					isError: true,
				},
			},
			true,
			THEME,
		);
		const expandedTexts = (expandedSingle as any).children.map((c: any) => c.text ?? "").join("\n");
		assert.match(expandedTexts, /─── Task ───/);
		assert.match(expandedTexts, /Error: boom/);
		assert.match(expandedTexts, /Signal: SIGTERM/);
		assert.match(expandedTexts, /stderr: err line/);
		assert.match(expandedTexts, /line 5/);
		assert.match(expandedTexts, /gemini-4-argon/);

		// Format tool calls across built-in and custom tools
		assert.match(
			formatToolCall("read", { path: "a.ts", offset: 2, limit: 5 }, (_c, t) => t),
			/read a\.ts:2-6/,
		);
		assert.equal(
			formatToolCall("write", { path: "a.ts", content: "1\n2\n3" }, (_c, t) => t),
			"write a.ts (3 lines)",
		);
		assert.equal(
			formatToolCall("edit", { path: "a.ts" }, (_c, t) => t),
			"edit a.ts",
		);
		assert.equal(
			formatToolCall("ls", { path: "src" }, (_c, t) => t),
			"ls src",
		);
		assert.equal(
			formatToolCall("find", { pattern: "*.ts", path: "src" }, (_c, t) => t),
			"find *.ts in src",
		);
		assert.equal(
			formatToolCall("grep", { pattern: "foo", path: "src" }, (_c, t) => t),
			"grep /foo/ in src",
		);

		// Chain and parallel expanded + running/completed/partial-failure views
		const runningChild = createResult("worker", "run", "running", { step: 2 });
		const pendingChild = createResult("research", "wait", "pending");
		const okChild: SingleResult = {
			...createResult("research", "scan", "completed", { step: 1 }),
			messages: [{ role: "assistant", content: [{ type: "text", text: "done ok" }] }],
		};
		const expandedChain = renderSubagentResult(
			{
				content: [{ type: "text", text: "ok" }],
				details: { mode: "chain", results: [okChild, runningChild], isError: false },
			},
			true,
			THEME,
		);
		assert.match((expandedChain as any).children.map((c: any) => c.text ?? "").join("\n"), /Step 1: research/);

		const runningParallel = renderSubagentResult(
			{
				content: [{ type: "text", text: "run" }],
				details: { mode: "parallel", results: [okChild, runningChild, pendingChild], isError: false },
			},
			false,
			THEME,
		);
		assert.match((runningParallel as any).text, /1\/3 done, 1 running, 1 pending/);
		assert.match((runningParallel as any).text, /\(running\.\.\.\)/);
		assert.match((runningParallel as any).text, /\(pending\.\.\.\)/);

		const expandedParallel = renderSubagentResult(
			{
				content: [{ type: "text", text: "ok" }],
				details: { mode: "parallel", results: [okChild, failedWithPriorCall], isError: true },
			},
			true,
			THEME,
		);
		assert.match((expandedParallel as any).children.map((c: any) => c.text ?? "").join("\n"), /parallel 1\/2 tasks/);
		const collapsedParallel = renderSubagentResult(
			{
				content: [{ type: "text", text: "ok" }],
				details: { mode: "parallel", results: [okChild, failedWithPriorCall], isError: true },
			},
			false,
			THEME,
		);
		assert.match((collapsedParallel as any).text, /parallel 1\/2 tasks/);
	});
});
