import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import subagentExtension from "../extensions/subagent/index.ts";
import { makeCtx, THEME, waitForDead, withEnv } from "./helpers.ts";

function setupExtension(fakePi: string, extraOptions: Record<string, unknown> = {}) {
	const tools = new Map<string, ToolDefinition>();
	const hooks = new Map<string, (...args: any[]) => any>();
	const commands = new Map<string, any>();
	const state = { staleAfterShutdown: false };
	const pi = {
		on(event: string, handler: (...args: any[]) => any) {
			hooks.set(event, handler);
			return () => {};
		},
		registerTool(tool: ToolDefinition) {
			tools.set(tool.name, tool);
		},
		registerCommand(name: string, options: any) {
			commands.set(name, options);
		},
		appendUsage() {
			if (state.staleAfterShutdown) throw new Error("stale ExtensionAPI after session replacement");
		},
	} as unknown as ExtensionAPI;
	subagentExtension(pi, {
		invocation: (args) => ({ command: process.execPath, args: [fakePi, ...args] }),
		postExitGraceMs: 80,
		...extraOptions,
	});
	return { subagent: tools.get("subagent")!, hooks, commands, state };
}

function writeModesFakePi(tmp: string, swapTarget: string, outsideDir: string, ignoreTermPidFile: string): string {
	const fakePi = path.join(tmp, "fake-pi-modes.mjs");
	fs.writeFileSync(
		fakePi,
		`
import fs from "node:fs";
import { spawn } from "node:child_process";
const taskArg = process.argv[process.argv.length - 1] || "";
if (taskArg.includes("FAIL_ME")) {
  process.stderr.write("boom task\\n");
  process.exit(1);
}
if (taskArg.includes("SWAP_CWD_OUTSIDE")) {
  fs.rmSync(${JSON.stringify(swapTarget)}, { recursive: true, force: true });
  fs.symlinkSync(${JSON.stringify(outsideDir)}, ${JSON.stringify(swapTarget)});
  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "swapped" }] } }) + "\\n");
} else if (taskArg.includes("IGNORE_TERM_SHUTDOWN")) {
  process.on("SIGTERM", () => {});
  const gcCode = "const fs = require('node:fs'); process.on('SIGTERM', () => {}); fs.writeFileSync(" + JSON.stringify(${JSON.stringify(ignoreTermPidFile)}) + ", String(process.pid)); setInterval(() => {}, 1000);";
  spawn(process.execPath, ["-e", gcCode], { stdio: "ignore" });
  const wait = () => {
    if (!fs.existsSync(${JSON.stringify(ignoreTermPidFile)})) { setTimeout(wait, 10); return; }
    process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "armed" }] } }) + "\\n");
  };
  wait();
  setInterval(() => {}, 1000);
} else if (taskArg.includes("WAIT_SHUTDOWN")) {
  process.on("SIGTERM", () => {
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
} else if (taskArg.includes("EMIT_BIG")) {
  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "x".repeat(52 * 1024) }] } }) + "\\n");
} else if (taskArg.includes("CHECK_TAIL")) {
  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "tail:" + taskArg.slice(-80) }] } }) + "\\n");
} else if (taskArg.includes("EMIT_DOLLAR")) {
  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "val=$& $1" }] } }) + "\\n");
} else {
  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "echo:" + taskArg }] } }) + "\\n");
}
`,
	);
	return fakePi;
}

describe("subagent extension integration", () => {
	it("enforces project-agent UI approval, displays tool/model details, caches by SHA-256, and rejects bad scopes", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-auth-"));
		const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-out-"));
		try {
			await withEnv({ PI_CODING_AGENT_DIR: path.join(tmp, "__empty_user_dir__") }, async () => {
				fs.mkdirSync(path.join(tmp, ".git"), { recursive: true });
				const projDir = path.join(tmp, ".pi", "agents");
				fs.mkdirSync(projDir, { recursive: true });
				const customFile = path.join(projDir, "custom.md");
				fs.writeFileSync(customFile, "---\nname: custom\ndescription: project agent\n---\nbody v1\n");
				fs.writeFileSync(
					path.join(projDir, "research.md"),
					"---\nname: research\ndescription: shadows builtin\ntools: [read, bash]\nmodel: google-vertex/gemini-4-argon\n---\nbody\n",
				);
				const fakePi = writeModesFakePi(tmp, path.join(tmp, "swap"), outsideDir, path.join(tmp, "gc.pid"));
				const { subagent, hooks } = setupExtension(fakePi);
				assert.equal(hooks.has("tool_result"), false);
				assert.equal(hooks.has("session_shutdown"), true);
				assert.equal(hooks.has("before_agent_start"), true);
				assert.equal(subagent.exposure, "model-only");
				assert.ok((subagent.promptGuidelines?.length ?? 0) > 0);
				assert.doesNotMatch(subagent.description, /fmind-review-\*/);
				assert.match(subagent.description, /plus any user agents in \.pi\/agents\./);

				const customUserDir = path.join(tmp, "__empty_user_dir__", "agents");
				fs.mkdirSync(customUserDir, { recursive: true });
				fs.writeFileSync(
					path.join(customUserDir, "alpha-review.md"),
					"---\nname: alpha-review\ndescription: custom user agent\ntools: [read, grep]\n---\nbody\n",
				);
				const { subagent: withUserAgent, hooks: userHooks, commands: userCommands } = setupExtension(fakePi);
				assert.doesNotMatch(withUserAgent.description, /alpha-review/);
				const agentsCmd = userCommands.get("agents");
				assert.ok(agentsCmd, "expected /agents command to be registered");
				assert.deepEqual(agentsCmd.getArgumentCompletions("p"), [{ value: "project", label: "project" }]);
				assert.equal(agentsCmd.getArgumentCompletions("z"), null);
				const notices: Array<{ msg: string; level?: string }> = [];
				const notifyCtx = (extra: Record<string, unknown> = {}) =>
					makeCtx(tmp, {
						ui: {
							confirm: async () => true,
							notify: (msg, level) => notices.push({ msg, level }),
							theme: THEME,
						},
						...extra,
					});
				await agentsCmd.handler("bad", notifyCtx());
				assert.equal(notices[0]?.level, "warning");
				notices.length = 0;
				await agentsCmd.handler("", notifyCtx());
				assert.match(notices[0]?.msg ?? "", /research \(builtin\)/);
				assert.match(notices[0]?.msg ?? "", /alpha-review \(user\)/);
				assert.match(notices[0]?.msg ?? "", /research \(project, shadows user\)/);
				notices.length = 0;
				await agentsCmd.handler("project", notifyCtx());
				assert.doesNotMatch(notices[0]?.msg ?? "", /alpha-review/);
				assert.match(notices[0]?.msg ?? "", /custom \(project\)/);
				notices.length = 0;
				await agentsCmd.handler("user", notifyCtx());
				assert.doesNotMatch(notices[0]?.msg ?? "", /shadows user/);
				assert.match(notices[0]?.msg ?? "", /alpha-review \(user\)/);

				const activeEvent = {
					systemPrompt: "",
					systemPromptOptions: { selectedTools: ["read", "subagent"], sections: {} as Record<string, string> },
				};
				await userHooks.get("before_agent_start")?.(activeEvent, makeCtx(tmp));
				assert.match(activeEvent.systemPromptOptions.sections.subagents ?? "", /alpha-review: custom user agent/);
				assert.match(activeEvent.systemPromptOptions.sections.subagents ?? "", /tools: read, grep/);

				const inactiveEvent = {
					systemPrompt: "",
					systemPromptOptions: {
						selectedTools: ["read"],
						sections: { subagents: "stale" } as Record<string, string>,
					},
				};
				await userHooks.get("before_agent_start")?.(inactiveEvent, makeCtx(tmp));
				assert.equal("subagents" in inactiveEvent.systemPromptOptions.sections, false);

				assert.ok(withUserAgent.renderCall?.({ agent: "research", task: "hi" }, THEME));
				assert.ok(
					withUserAgent.renderResult?.(
						{ content: [{ type: "text", text: "ok" }], details: undefined },
						{ expanded: false },
						THEME,
					),
				);

				const headlessBlocked = await subagent.execute(
					"1",
					{ agent: "custom", task: "run", agentScope: "project" },
					undefined,
					undefined,
					makeCtx(tmp, { hasUI: false, isProjectTrusted: () => true }),
				);
				assert.equal(headlessBlocked.isError, true);
				assert.match(headlessBlocked.content[0]?.text ?? "", /not approved/i);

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
							confirm: async (_t, msg) => {
								confirmMessages.push(msg);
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

				let approveCalls = 0;
				const uiApproveCtx = makeCtx(tmp, {
					hasUI: true,
					isProjectTrusted: () => true,
					ui: {
						confirm: async (_t, msg) => {
							approveCalls++;
							assert.match(msg, /tools: read, grep, find, ls; model: inherit; mcp: disabled/);
							return true;
						},
						notify: () => {},
						theme: THEME,
					},
				});
				assert.equal(
					(
						await subagent.execute(
							"3",
							{ agent: "custom", task: "first", agentScope: "project" },
							undefined,
							undefined,
							uiApproveCtx,
						)
					).isError,
					undefined,
				);
				assert.equal(approveCalls, 1);
				const approvedNotices: string[] = [];
				// Verify /agents reflects live approval state on the same extension instance
				const { subagent: cmdSub, commands: cmdMap } = setupExtension(fakePi);
				await cmdSub.execute(
					"a1",
					{ agent: "custom", task: "approve-me", agentScope: "project" },
					undefined,
					undefined,
					makeCtx(tmp, { hasUI: true, isProjectTrusted: () => true }),
				);
				await cmdMap.get("agents").handler("project", {
					...makeCtx(tmp),
					ui: { confirm: async () => true, notify: (m: string) => approvedNotices.push(m), theme: THEME },
				});
				assert.match(approvedNotices[0] ?? "", /custom \(project, approved\)/);
				assert.equal(
					(
						await subagent.execute(
							"4",
							{ agent: "custom", task: "second", agentScope: "project" },
							undefined,
							undefined,
							uiApproveCtx,
						)
					).isError,
					undefined,
				);
				assert.equal(approveCalls, 1);
				fs.writeFileSync(customFile, "---\nname: custom\ndescription: project agent\n---\nbody v2\n");
				assert.equal(
					(
						await subagent.execute(
							"5",
							{ agent: "custom", task: "third", agentScope: "project" },
							undefined,
							undefined,
							uiApproveCtx,
						)
					).isError,
					undefined,
				);
				assert.equal(approveCalls, 2);

				await hooks.get("session_shutdown")?.({}, makeCtx(tmp));
				assert.equal(
					(
						await subagent.execute(
							"6",
							{ agent: "custom", task: "fourth", agentScope: "project" },
							undefined,
							undefined,
							uiApproveCtx,
						)
					).isError,
					undefined,
				);
				assert.equal(approveCalls, 3);

				const badScope = await subagent.execute(
					"7",
					{ agent: "custom", task: "run", agentScope: "all" as any },
					undefined,
					undefined,
					makeCtx(tmp, { hasUI: false, isProjectTrusted: () => true }),
				);
				assert.equal(badScope.isError, true);
			});
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
			fs.rmSync(outsideDir, { recursive: true, force: true });
		}
	});

	it("enforces chain and parallel limits, preserves literal $&, truncates {previous}, and blocks cwd TOCTOU swaps", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-chain-"));
		const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-out2-"));
		try {
			await withEnv({ PI_CODING_AGENT_DIR: path.join(tmp, "__empty_user_dir__") }, async () => {
				const swapTarget = path.join(tmp, "swap-sub");
				fs.mkdirSync(swapTarget, { recursive: true });
				const fakePi = writeModesFakePi(tmp, swapTarget, outsideDir, path.join(tmp, "gc.pid"));
				const { subagent } = setupExtension(fakePi);

				const tooLongChain = Array.from({ length: 9 }, () => ({ agent: "research", task: "step" }));
				const chainBlocked = await subagent.execute("1", { chain: tooLongChain }, undefined, undefined, makeCtx(tmp));
				assert.equal(chainBlocked.isError, true);
				assert.match(chainBlocked.content[0]?.text ?? "", /Too many chain steps/i);

				const tooManyParallel = Array.from({ length: 9 }, () => ({ agent: "research", task: "job" }));
				const parallelBlocked = await subagent.execute(
					"2",
					{ tasks: tooManyParallel },
					undefined,
					undefined,
					makeCtx(tmp),
				);
				assert.equal(parallelBlocked.isError, true);
				assert.match(parallelBlocked.content[0]?.text ?? "", /Too many parallel tasks/i);

				const chainOk = await subagent.execute(
					"3",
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

				const chainTrunc = await subagent.execute(
					"3b",
					{
						chain: [
							{ agent: "research", task: "EMIT_BIG" },
							{ agent: "research", task: "CHECK_TAIL {previous}" },
						],
					},
					undefined,
					undefined,
					makeCtx(tmp),
				);
				assert.equal(chainTrunc.isError, undefined);
				assert.match(chainTrunc.content[0]?.text ?? "", /\[Previous step output truncated: \d+ bytes omitted\.\]/);
				assert.doesNotMatch(chainTrunc.content[0]?.text ?? "", /tool details/);

				const chainFail = await subagent.execute(
					"4",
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
					"5",
					{ chain: [{ agent: "research", task: "a".repeat(70 * 1024) }] },
					undefined,
					undefined,
					makeCtx(tmp),
				);
				assert.equal(chainTooBig.isError, true);
				assert.match(chainTooBig.content[0]?.text ?? "", /exceeds/i);

				const chainAmp = await subagent.execute(
					"5b",
					{
						chain: [
							{ agent: "research", task: "EMIT_BIG" },
							{ agent: "research", task: "{previous}".repeat(11_000) },
						],
					},
					undefined,
					undefined,
					makeCtx(tmp),
				);
				assert.equal(chainAmp.isError, true);
				assert.match(chainAmp.content[0]?.text ?? "", /exceeds/i);

				const toctouChain = await subagent.execute(
					"6",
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

				const parallelRes = await subagent.execute(
					"7",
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
			});
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
			fs.rmSync(outsideDir, { recursive: true, force: true });
		}
	});

	it("caps parallel concurrency for loopback baseUrl and local agent models using a barrier", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-conc-"));
		try {
			await withEnv({ PI_CODING_AGENT_DIR: path.join(tmp, "agent") }, async () => {
				const userAgentsDir = path.join(tmp, "agent", "agents");
				fs.mkdirSync(userAgentsDir, { recursive: true });
				fs.writeFileSync(
					path.join(userAgentsDir, "local-worker.md"),
					"---\nname: local-worker\ndescription: local muse model\nmodel: muse/glimmer-1.5\n---\nbody\n",
				);
				const activeDir = path.join(tmp, "parallel-active");
				const countsFile = path.join(tmp, "parallel-counts.log");
				fs.mkdirSync(activeDir, { recursive: true });
				const barrierPi = path.join(tmp, "fake-pi-barrier.mjs");
				fs.writeFileSync(
					barrierPi,
					`
import fs from "node:fs";
import path from "node:path";
const taskArg = process.argv[process.argv.length - 1] || "";
const marker = path.join(${JSON.stringify(activeDir)}, String(process.pid));
fs.writeFileSync(marker, "1");
let maxSeen = fs.readdirSync(${JSON.stringify(activeDir)}).length;
if (taskArg.includes("BARRIER2")) {
  for (let i = 0; i < 200; i++) {
    const n = fs.readdirSync(${JSON.stringify(activeDir)}).length;
    if (n > maxSeen) maxSeen = n;
    if (n >= 2) break;
    await new Promise((r) => setTimeout(r, 10));
  }
} else {
  for (let i = 0; i < 20; i++) {
    const n = fs.readdirSync(${JSON.stringify(activeDir)}).length;
    if (n > maxSeen) maxSeen = n;
    await new Promise((r) => setTimeout(r, 10));
  }
}
fs.appendFileSync(${JSON.stringify(countsFile)}, maxSeen + "\\n");
fs.rmSync(marker, { force: true });
process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } }) + "\\n");
`,
				);
				const { subagent } = setupExtension(barrierPi);
				const maxSeen = () =>
					Math.max(
						...fs
							.readFileSync(countsFile, "utf8")
							.trim()
							.split("\n")
							.map((v) => Number.parseInt(v, 10)),
					);

				fs.writeFileSync(countsFile, "");
				await subagent.execute(
					"1",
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
				assert.equal(maxSeen(), 1);

				fs.writeFileSync(countsFile, "");
				await subagent.execute(
					"2",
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
				assert.equal(maxSeen(), 1);

				fs.writeFileSync(countsFile, "");
				await subagent.execute(
					"3",
					{
						tasks: [
							{ agent: "research", task: "BARRIER2 a" },
							{ agent: "research", task: "BARRIER2 b" },
						],
					},
					undefined,
					undefined,
					makeCtx(tmp, { model: { provider: "google-vertex", id: "gemini-4-argon" } }),
				);
				assert.equal(maxSeen(), 2);
			});
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("awaits session_shutdown, tolerates stale callbacks, and SIGKILL-reaps SIGTERM-ignoring children", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-shutdown-"));
		const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-out3-"));
		try {
			await withEnv({ PI_CODING_AGENT_DIR: path.join(tmp, "__empty_user_dir__") }, async () => {
				const gcPidFile = path.join(tmp, "gc-shutdown.pid");
				const fakePi = writeModesFakePi(tmp, path.join(tmp, "swap"), outsideDir, gcPidFile);
				const { subagent, hooks, state } = setupExtension(fakePi, { shutdownGraceMs: 120 });

				let shutdownPromise: Promise<void> | undefined;
				const singleRes = await subagent.execute(
					"1",
					{ agent: "research", task: "WAIT_SHUTDOWN" },
					undefined,
					(partial) => {
						if (state.staleAfterShutdown) throw new Error("disposed UI callback");
						if (partial.content[0]?.text === "waiting") {
							state.staleAfterShutdown = true;
							shutdownPromise = hooks.get("session_shutdown")?.({}, makeCtx(tmp));
						}
					},
					makeCtx(tmp),
				);
				await shutdownPromise;
				assert.equal(singleRes.isError, true);
				assert.equal((singleRes.details as any).results[0].status, "aborted");

				state.staleAfterShutdown = false;
				shutdownPromise = undefined;
				const parallelShutdown = await subagent.execute(
					"2",
					{
						tasks: [
							{ agent: "research", task: "WAIT_SHUTDOWN" },
							{ agent: "research", task: "WAIT_SHUTDOWN" },
						],
					},
					undefined,
					(partial) => {
						if (state.staleAfterShutdown) throw new Error("disposed parallel UI callback");
						const results = (partial.details as any)?.results ?? [];
						if (results.some((r: any) => r.messages?.length > 0)) {
							state.staleAfterShutdown = true;
							shutdownPromise = hooks.get("session_shutdown")?.({}, makeCtx(tmp));
						}
					},
					makeCtx(tmp),
				);
				await shutdownPromise;
				assert.equal(parallelShutdown.isError, true);
				assert.equal((parallelShutdown.details as any).results.length, 2);

				// SIGTERM-ignoring child + grandchild must be SIGKILLed and prompt temp dir removed when shutdownGraceMs expires
				const scopedTmp = path.join(tmp, "tmp-prompts");
				fs.mkdirSync(scopedTmp, { recursive: true });
				state.staleAfterShutdown = false;
				shutdownPromise = undefined;
				let shutdownStartedAt = 0;
				const ignoredRes = await withEnv({ TMPDIR: scopedTmp }, () =>
					subagent.execute(
						"3",
						{ agent: "research", task: "IGNORE_TERM_SHUTDOWN" },
						undefined,
						(partial) => {
							if (partial.content[0]?.text === "armed" && !shutdownPromise) {
								shutdownStartedAt = performance.now();
								shutdownPromise = hooks.get("session_shutdown")?.({}, makeCtx(tmp));
							}
						},
						makeCtx(tmp),
					),
				);
				await shutdownPromise;
				assert.equal(ignoredRes.isError, true);
				assert.equal(await waitForDead(Number.parseInt(fs.readFileSync(gcPidFile, "utf8"), 10)), true);
				assert.deepEqual(
					fs.readdirSync(scopedTmp, { withFileTypes: true }).filter((e) => e.name.startsWith("pi-subagent-")),
					[],
				);
				assert.ok(
					performance.now() - shutdownStartedAt < 2_500,
					"shutdown cleanup must SIGKILL well before 5s killTimer",
				);

				const postShutdown = await subagent.execute(
					"4",
					{ agent: "research", task: "after-new-session" },
					undefined,
					undefined,
					makeCtx(tmp),
				);
				assert.equal(postShutdown.isError, undefined);
				assert.match(postShutdown.content[0]?.text ?? "", /after-new-session/);
			});
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
			fs.rmSync(outsideDir, { recursive: true, force: true });
		}
	});
});
