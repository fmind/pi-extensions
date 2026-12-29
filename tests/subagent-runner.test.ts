import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resolveAgent } from "../extensions/subagent/agents.ts";
import { applyJsonSessionLine, runSingleAgent } from "../extensions/subagent/runner.ts";
import {
	createResult,
	formatFailureStatus,
	getFinalOutput,
	MAX_STDERR_BYTES,
	resolveParallelConcurrency,
	resolveSubagentTimeoutMs,
	truncateChainPrevious,
	truncateModelOutput,
	truncateParallelOutput,
} from "../extensions/subagent/utils.ts";
import { waitForDead, withEnv } from "./helpers.ts";

describe("subagent runner and utils", () => {
	it("compacts assistant messages, strips thinking/heavy args, trims prior prose, and enforces message cap", () => {
		const current = createResult("reviewer", "check", "running");
		const noopPi = { appendUsage() {} } as unknown as ExtensionAPI;

		const bigFile = "line\n".repeat(50_000);
		const applied = applyJsonSessionLine(
			JSON.stringify({
				type: "message_end",
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "secret chain of thought", thinkingSignature: "sig".repeat(1000) },
						{ type: "text", text: "A".repeat(2_000) },
						{ type: "toolCall", name: "write", arguments: { path: "big.ts", content: bigFile } },
						{ type: "toolCall", name: "edit", arguments: { path: "a.ts", oldText: "old", newText: "new" } },
						{ type: "toolCall", name: "bash", arguments: { command: "echo ".repeat(100) } },
						{ type: "toolCall", name: "custom", arguments: { blob: "z".repeat(500) } },
					],
				},
			}),
			current,
			noopPi,
			"reviewer",
		);
		assert.equal(applied, true);
		const firstParts = (current.messages[0] as any).content;
		assert.equal(
			firstParts.some((p: any) => p.type === "thinking"),
			false,
		);
		const writeCall = firstParts.find((p: any) => p.name === "write");
		assert.equal(writeCall.arguments.content, undefined);
		assert.equal(writeCall.arguments.lineCount, 50_001);
		const editCall = firstParts.find((p: any) => p.name === "edit");
		assert.deepEqual(editCall.arguments, { path: "a.ts" });
		const bashCall = firstParts.find((p: any) => p.name === "bash");
		assert.ok(bashCall.arguments.command.length <= 120);
		const customCall = firstParts.find((p: any) => p.name === "custom");
		assert.ok(typeof customCall.arguments._truncated === "string");

		applyJsonSessionLine(
			JSON.stringify({
				type: "message_end",
				message: { role: "assistant", content: [{ type: "text", text: "Final answer" }] },
			}),
			current,
			noopPi,
			"reviewer",
		);
		assert.equal(getFinalOutput(current.messages), "Final answer");
		const priorText = (current.messages[0] as any).content.find((p: any) => p.type === "text").text;
		assert.ok(Buffer.byteLength(priorText, "utf8") <= 512, "prior prose must be trimmed");

		// Assistant text > 64 KiB gets explicit truncation suffix in stored details
		const huge = "B".repeat(70 * 1024);
		const hugeRes = createResult("reviewer", "check", "running");
		applyJsonSessionLine(
			JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: huge }] } }),
			hugeRes,
			noopPi,
			"reviewer",
		);
		const storedHuge = getFinalOutput(hugeRes.messages);
		assert.ok(Buffer.byteLength(storedHuge, "utf8") <= 64 * 1024);
		assert.match(storedHuge, /\[Output truncated in stored details: \d+ bytes omitted\.\]/);

		// Contentless assistant error and non-assistant events
		const contentless = createResult("reviewer", "check", "running");
		assert.equal(
			applyJsonSessionLine(
				JSON.stringify({
					type: "message_end",
					message: { role: "assistant", stopReason: "error", errorMessage: "aborted" },
				}),
				contentless,
				noopPi,
				"reviewer",
			),
			true,
		);
		assert.equal(contentless.usage.turns, 1);
		assert.equal(getFinalOutput(contentless.messages), "");
		assert.equal(applyJsonSessionLine("null", current, noopPi, "reviewer"), false);
		assert.equal(applyJsonSessionLine("{}", current, noopPi, "reviewer"), false);
		assert.equal(
			applyJsonSessionLine(
				JSON.stringify({ type: "message_end", message: { role: "toolResult", toolName: "read", content: "big" } }),
				current,
				noopPi,
				"reviewer",
			),
			false,
		);
		assert.equal(
			applyJsonSessionLine(
				JSON.stringify({ type: "message_end", message: { role: "user", content: "prompt" } }),
				current,
				noopPi,
				"reviewer",
			),
			false,
		);
		assert.equal(current.messages.length, 2);

		// Cap total stored messages to 200
		for (let i = 0; i < 210; i++) {
			applyJsonSessionLine(
				JSON.stringify({
					type: "message_end",
					message: { role: "assistant", content: [{ type: "text", text: `msg-${i}` }] },
				}),
				current,
				noopPi,
				"reviewer",
			);
		}
		assert.equal(current.messages.length, 200);
		assert.equal(getFinalOutput(current.messages), "msg-209");

		// Zero-token / zero-cost usage skips pi.appendUsage; partial usage is normalized cleanly
		const usageCalls: Array<Record<string, unknown>> = [];
		const spyPi = {
			appendUsage(entry: Record<string, unknown>) {
				usageCalls.push(entry);
			},
		} as unknown as ExtensionAPI;
		const usageRes = createResult("reviewer", "check", "running");
		applyJsonSessionLine(
			JSON.stringify({
				type: "message_end",
				message: {
					role: "assistant",
					provider: "google-vertex",
					model: "gemini-4-argon",
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
					content: [],
				},
			}),
			usageRes,
			spyPi,
			"reviewer",
		);
		assert.equal(usageCalls.length, 0);

		applyJsonSessionLine(
			JSON.stringify({
				type: "message_end",
				message: {
					role: "assistant",
					provider: "google-vertex",
					model: "gemini-4-argon",
					usage: { input: 10, output: 5 },
					content: [{ type: "text", text: "ok" }],
				},
			}),
			usageRes,
			spyPi,
			"reviewer",
		);
		assert.equal(usageCalls.length, 1);
		assert.equal((usageCalls[0] as any).usage.totalTokens, 15);
		assert.deepEqual((usageCalls[0] as any).usage.cost, {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0,
		});
	});

	it("parses strict concurrency and timeout env vars and truncates outputs safely", () => {
		assert.equal(resolveParallelConcurrency("llama.cpp"), 1);
		assert.equal(resolveParallelConcurrency("muse"), 1);
		assert.equal(resolveParallelConcurrency("muse-inference"), 1);
		assert.equal(resolveParallelConcurrency("google-vertex"), 4);
		assert.equal(resolveParallelConcurrency("vllm-mlx", { envValue: "2" }), 2);
		assert.equal(resolveParallelConcurrency("google-vertex", { envValue: "6" }), 6);
		assert.equal(resolveParallelConcurrency("google-vertex", { envValue: "99" }), 8);
		assert.equal(resolveParallelConcurrency("google-vertex", { envValue: "2abc" }), 4);
		assert.equal(resolveParallelConcurrency("custom-openai", { baseUrl: "http://127.0.0.1:8000/v1" }), 1);
		assert.equal(resolveParallelConcurrency("custom-openai", { baseUrl: "http://localhost:11434/v1" }), 1);
		assert.equal(resolveParallelConcurrency("custom-openai", { baseUrl: "http://[::1]:8000/v1" }), 1);
		assert.equal(resolveParallelConcurrency("custom-openai", { baseUrl: "http://[::]:8000/v1" }), 1);
		assert.equal(resolveParallelConcurrency("custom-openai", { baseUrl: "http://localhost.:11434/v1" }), 1);
		assert.equal(resolveParallelConcurrency("custom-openai", { baseUrl: "http://127.0.0.2:8000/v1" }), 1);
		assert.equal(resolveParallelConcurrency("custom-openai", { baseUrl: "http://[::ffff:127.0.0.1]:8000/v1" }), 1);
		assert.equal(resolveParallelConcurrency("custom-openai", { baseUrl: "https://api.example.com/v1" }), 4);
		assert.equal(resolveParallelConcurrency("google-vertex", { taskModels: ["muse/glimmer-1.5"] }), 1);
		assert.equal(resolveParallelConcurrency("google-vertex", { envValue: "3", taskModels: ["muse/glimmer-1.5"] }), 3);

		assert.equal(resolveSubagentTimeoutMs(undefined), 600_000);
		assert.equal(resolveSubagentTimeoutMs("500"), 600_000);
		assert.equal(resolveSubagentTimeoutMs("1000ms"), 600_000);
		assert.equal(resolveSubagentTimeoutMs("5000"), 5_000);
		assert.equal(resolveSubagentTimeoutMs("99999999"), 3_600_000);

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
		assert.equal(body.charCodeAt(body.length - 1) >= 0xd800 && body.charCodeAt(body.length - 1) <= 0xdbff, false);

		const chainTrunc = truncateChainPrevious(emojiPayload);
		assert.match(chainTrunc, /\[Previous step output truncated: \d+ bytes omitted\.\]/);
		assert.doesNotMatch(chainTrunc, /tool details/);

		const multiLineTrunc = truncateModelOutput("line\n".repeat(15_000));
		assert.match(multiLineTrunc, /^line\n/);
		assert.match(
			multiLineTrunc,
			/\[Output truncated: \d+ bytes omitted\. Stored details retain up to 64 KiB per text block\.\]/,
		);

		const singleLineTrunc = truncateModelOutput("a".repeat(60_000));
		assert.ok(singleLineTrunc.startsWith("a".repeat(1000)));
		assert.match(
			singleLineTrunc,
			/\[Output truncated: \d+ bytes omitted\. Stored details retain up to 64 KiB per text block\.\]/,
		);

		const emojiSingleLineTrunc = truncateModelOutput("🚀".repeat(15_000));
		const emojiPrefix = emojiSingleLineTrunc.split("\n\n[Output truncated:")[0]!;
		assert.ok(emojiPrefix.startsWith("🚀".repeat(100)));
		assert.equal(
			emojiPrefix.charCodeAt(emojiPrefix.length - 1) >= 0xd800 &&
				emojiPrefix.charCodeAt(emojiPrefix.length - 1) <= 0xdbff,
			false,
		);
	});

	it("settles prompt temp-file write failures to a failed SingleResult instead of throwing", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-runner-tmpdir-"));
		const badTmp = path.join(tmp, "not-a-dir");
		fs.writeFileSync(badTmp, "blocker");
		try {
			await withEnv({ PI_CODING_AGENT_DIR: path.join(tmp, "agent"), TMPDIR: badTmp }, async () => {
				const pi = { appendUsage() {} } as unknown as ExtensionAPI;
				const resolved = resolveAgent(tmp, "user", "research");
				const result = await runSingleAgent({
					pi,
					dispatchDefaults: { contextTrusted: true },
					resolvedAgent: resolved,
					agentName: "research",
					task: "hi",
				});
				assert.equal(result.status, "failed");
				assert.match(result.errorMessage ?? "", /Failed to write subagent prompt file/);
			});
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("passes isolation flags, appends usage, caps stderr, and settles cleanly on abort and timeout", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-runner-test-"));
		try {
			const userAgentDir = path.join(tmp, "user-agent-dir");
			fs.mkdirSync(path.join(userAgentDir, "agents"), { recursive: true });
			const globalAgentsMd = path.join(userAgentDir, "AGENTS.md");
			fs.writeFileSync(globalAgentsMd, "# Global AGENTS\n");
			fs.writeFileSync(
				path.join(userAgentDir, "agents", "open-user.md"),
				"---\nname: open-user\ndescription: user agent without explicit tools\n---\nbody\n",
			);

			await withEnv({ PI_CODING_AGENT_DIR: userAgentDir }, async () => {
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
  const pidFile = taskArg.match(/PIDFILE=(\\S+)/)[1];
  const gcCode = "const fs = require('node:fs'); process.on('SIGTERM', () => {}); fs.writeFileSync(" + JSON.stringify(pidFile) + ", String(process.pid)); setInterval(() => {}, 1000);";
  spawn(process.execPath, ["-e", gcCode], { stdio: ignoreStdio ? "ignore" : "inherit" });
  const waitReady = () => {
    if (!fs.existsSync(pidFile)) { setTimeout(waitReady, 10); return; }
    process.stderr.write("x".repeat(40000));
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
				const invocation = (args: string[]) => ({ command: process.execPath, args: [fakePi, ...args] });

				const okRes = await runSingleAgent({
					pi,
					dispatchDefaults: { model: "google-vertex/gemini-4-argon", thinkingLevel: "high", contextTrusted: false },
					resolvedAgent: resolved,
					agentName: "research",
					task: "--not-a-flag",
					options: { invocation },
				});
				assert.equal(okRes.status, "completed");
				const passedArgs = JSON.parse(fs.readFileSync(argCapture, "utf8")) as string[];
				assert.ok(passedArgs.includes("--no-approve"));
				assert.ok(passedArgs.includes("--no-mcp"));
				assert.ok(passedArgs.includes("--no-context-files"));
				assert.ok(passedArgs.includes(globalAgentsMd));
				assert.equal(passedArgs[passedArgs.indexOf("--exclude-tools") + 1], "subagent");
				assert.equal(passedArgs[passedArgs.indexOf("--tools") + 1], "read,grep,find,ls");
				assert.equal(passedArgs[passedArgs.indexOf("--model") + 1], "google-vertex/gemini-4-argon");
				assert.equal(passedArgs[passedArgs.indexOf("--thinking") + 1], "high");
				const sepIdx = passedArgs.indexOf("--");
				assert.ok(sepIdx > 0 && passedArgs[sepIdx + 1] === "Task: --not-a-flag");
				assert.equal(usageRecords.length, 1);
				assert.equal(usageRecords[0]?.kind, "subagent");

				const openUser = resolveAgent(tmp, "user", "open-user");
				const openRes = await runSingleAgent({
					pi,
					dispatchDefaults: { contextTrusted: true },
					resolvedAgent: openUser,
					agentName: "open-user",
					task: "check",
					options: { invocation },
				});
				assert.equal(openRes.status, "completed");
				const openArgs = JSON.parse(fs.readFileSync(argCapture, "utf8")) as string[];
				assert.ok(!openArgs.includes("--no-context-files"));
				assert.ok(openArgs.includes("--no-mcp"));
				assert.ok(!openArgs.includes("--tools"));

				const customThinkingRes = await runSingleAgent({
					pi,
					dispatchDefaults: { model: "google-vertex/gemini-4-argon", thinkingLevel: "low", contextTrusted: true },
					resolvedAgent: {
						...resolved,
						agent: { ...resolved.agent!, model: "google-vertex/gemini-3.8-flash", thinking: "xhigh" },
					},
					agentName: "research",
					task: "check thinking",
					options: { invocation },
				});
				assert.equal(customThinkingRes.status, "completed");
				const customThinkingArgs = JSON.parse(fs.readFileSync(argCapture, "utf8")) as string[];
				assert.equal(customThinkingArgs[customThinkingArgs.indexOf("--model") + 1], "google-vertex/gemini-3.8-flash");
				assert.equal(customThinkingArgs[customThinkingArgs.indexOf("--thinking") + 1], "xhigh");

				const customModelOnlyRes = await runSingleAgent({
					pi,
					dispatchDefaults: { model: "google-vertex/gemini-4-argon", thinkingLevel: "low", contextTrusted: true },
					resolvedAgent: {
						...resolved,
						agent: { ...resolved.agent!, model: "google-vertex/gemini-3.8-flash", thinking: undefined },
					},
					agentName: "research",
					task: "check model only",
					options: { invocation },
				});
				assert.equal(customModelOnlyRes.status, "completed");
				const customModelOnlyArgs = JSON.parse(fs.readFileSync(argCapture, "utf8")) as string[];
				assert.equal(customModelOnlyArgs[customModelOnlyArgs.indexOf("--model") + 1], "google-vertex/gemini-3.8-flash");
				assert.ok(!customModelOnlyArgs.includes("--thinking"));

				// Abort with inherited-stdio grandchild
				const inheritPidFile = path.join(tmp, "gc-inherit.pid");
				const abortCtrl = new AbortController();
				const abortedRes = await runSingleAgent({
					pi,
					dispatchDefaults: { contextTrusted: true },
					resolvedAgent: resolved,
					agentName: "research",
					task: `HANG_GRANDCHILD PIDFILE=${inheritPidFile}`,
					signal: abortCtrl.signal,
					onProgress(partial) {
						if (getFinalOutput(partial.messages) === "partial") abortCtrl.abort();
					},
					options: { invocation, postExitGraceMs: 100 },
				});
				assert.equal(abortedRes.status, "aborted");
				assert.equal(abortedRes.usage.turns, 2);
				assert.ok(Buffer.byteLength(abortedRes.stderr, "utf8") <= MAX_STDERR_BYTES + 64);
				assert.equal(await waitForDead(Number.parseInt(fs.readFileSync(inheritPidFile, "utf8"), 10)), true);

				// Abort with stdio:"ignore" grandchild
				const ignorePidFile = path.join(tmp, "gc-ignore.pid");
				const ignoreAbortCtrl = new AbortController();
				const ignoredRes = await runSingleAgent({
					pi,
					dispatchDefaults: { contextTrusted: true },
					resolvedAgent: resolved,
					agentName: "research",
					task: `HANG_GRANDCHILD IGNORE_STDIO PIDFILE=${ignorePidFile}`,
					signal: ignoreAbortCtrl.signal,
					onProgress(partial) {
						if (getFinalOutput(partial.messages) === "partial") ignoreAbortCtrl.abort();
					},
					options: { invocation, postExitGraceMs: 250 },
				});
				assert.equal(ignoredRes.status, "aborted");
				assert.equal(await waitForDead(Number.parseInt(fs.readFileSync(ignorePidFile, "utf8"), 10)), true);

				// Timeout kills child + armed grandchild
				const timeoutPidFile = path.join(tmp, "gc-timeout.pid");
				const timedOutRes = await runSingleAgent({
					pi,
					dispatchDefaults: { contextTrusted: true },
					resolvedAgent: resolved,
					agentName: "research",
					task: `HANG_GRANDCHILD PIDFILE=${timeoutPidFile}`,
					options: { invocation, timeoutMs: 1_500, postExitGraceMs: 100 },
				});
				assert.equal(timedOutRes.status, "failed");
				assert.match(timedOutRes.errorMessage ?? "", /timed out/i);
				assert.ok(fs.existsSync(timeoutPidFile));
				assert.equal(await waitForDead(Number.parseInt(fs.readFileSync(timeoutPidFile, "utf8"), 10)), true);
			});
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("preserves terminal cause over stale retryable provider errors on abort and timeout", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-runner-stale-"));
		try {
			await withEnv({ PI_CODING_AGENT_DIR: path.join(tmp, "empty-agent") }, async () => {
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
				const pi = { appendUsage() {} } as unknown as ExtensionAPI;
				const resolved = resolveAgent(tmp, "user", "research");
				const invocation = (args: string[]) => ({ command: process.execPath, args: [staleErrPi, ...args] });

				const staleAbortCtrl = new AbortController();
				const staleAborted = await runSingleAgent({
					pi,
					dispatchDefaults: { contextTrusted: true },
					resolvedAgent: resolved,
					agentName: "research",
					task: "retry-then-abort",
					signal: staleAbortCtrl.signal,
					onProgress(partial) {
						if (partial.errorMessage?.includes("429 rate limit")) staleAbortCtrl.abort();
					},
					options: { invocation, postExitGraceMs: 80 },
				});
				assert.equal(staleAborted.status, "aborted");
				assert.equal(formatFailureStatus(staleAborted), "aborted");
				assert.match(staleAborted.errorMessage ?? "", /aborted/i);
				assert.match(staleAborted.errorMessage ?? "", /429 rate limit/);

				const staleTimedOut = await runSingleAgent({
					pi,
					dispatchDefaults: { contextTrusted: true },
					resolvedAgent: resolved,
					agentName: "research",
					task: "retry-then-timeout",
					options: { invocation, timeoutMs: 1200, postExitGraceMs: 80 },
				});
				assert.equal(staleTimedOut.status, "failed");
				assert.equal(staleTimedOut.exitCode, 0);
				assert.equal(staleTimedOut.timedOut, true);
				assert.equal(formatFailureStatus(staleTimedOut), "failed");
				assert.match(staleTimedOut.errorMessage ?? "", /timed out/i);
				assert.match(staleTimedOut.errorMessage ?? "", /429 rate limit/);
			});
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("handles post-exit timeout race, active stdout drain debounce, and orphan reaping on normal/signal exit", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-runner-drain-"));
		try {
			await withEnv({ PI_CODING_AGENT_DIR: path.join(tmp, "empty-agent") }, async () => {
				const pi = { appendUsage() {} } as unknown as ExtensionAPI;
				const resolved = resolveAgent(tmp, "user", "research");

				// 1. Clean exit while grandchild keeps stdio open: timeout firing during postExitGraceMs must NOT mark timedOut,
				//    and grandchild must be reaped when postExitTimer finishes.
				const normalPidFile = path.join(tmp, "gc-normal.pid");
				const normalPi = path.join(tmp, "normal-orphan.mjs");
				fs.writeFileSync(
					normalPi,
					`
import fs from "node:fs";
import { spawn } from "node:child_process";
const gcCode = "const fs = require('node:fs'); fs.writeFileSync(" + JSON.stringify(${JSON.stringify(normalPidFile)}) + ", String(process.pid)); setInterval(() => {}, 1000);";
spawn(process.execPath, ["-e", gcCode], { stdio: "inherit" });
const wait = () => {
  if (!fs.existsSync(${JSON.stringify(normalPidFile)})) { setTimeout(wait, 10); return; }
  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "clean-ok" }] } }) + "\\n");
  process.exit(0);
};
wait();
`,
				);
				const normalRes = await runSingleAgent({
					pi,
					dispatchDefaults: { contextTrusted: true },
					resolvedAgent: resolved,
					agentName: "research",
					task: "normal",
					options: {
						invocation: (args) => ({ command: process.execPath, args: [normalPi, ...args] }),
						timeoutMs: 900,
						postExitGraceMs: 1_200,
					},
				});
				assert.equal(normalRes.status, "completed");
				assert.equal(normalRes.timedOut, undefined);
				assert.equal(getFinalOutput(normalRes.messages), "clean-ok");
				assert.equal(await waitForDead(Number.parseInt(fs.readFileSync(normalPidFile, "utf8"), 10)), true);

				// 2. Active post-exit stdout drain resets postExitTimer so a trailing multi-chunk JSONL line arrives intact.
				//    Parent waits for grandchild readiness marker before exiting to avoid cold-start races.
				const drainReadyFile = path.join(tmp, "drain.ready");
				const drainPi = path.join(tmp, "drain-chunks.mjs");
				fs.writeFileSync(
					drainPi,
					`
import fs from "node:fs";
import { spawn } from "node:child_process";
const ready = ${JSON.stringify(drainReadyFile)};
const payload = JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "drained-line" }] } });
const mid = Math.floor(payload.length / 2);
const childCode = "const fs = require('node:fs'); const p = " + JSON.stringify(payload) + "; const m = " + mid + "; fs.writeFileSync(" + JSON.stringify(ready) + ", '1'); setTimeout(() => { process.stdout.write(p.slice(0, m)); setTimeout(() => { process.stdout.write(p.slice(m)); setTimeout(() => process.exit(0), 20); }, 80); }, 60);";
spawn(process.execPath, ["-e", childCode], { stdio: "inherit" });
const wait = () => {
  if (!fs.existsSync(ready)) { setTimeout(wait, 10); return; }
  process.exit(0);
};
wait();
`,
				);
				const drainRes = await runSingleAgent({
					pi,
					dispatchDefaults: { contextTrusted: true },
					resolvedAgent: resolved,
					agentName: "research",
					task: "drain",
					options: {
						invocation: (args) => ({ command: process.execPath, args: [drainPi, ...args] }),
						postExitGraceMs: 150,
						postExitMaxDrainMs: 2_000,
					},
				});
				assert.equal(drainRes.status, "completed");
				assert.equal(getFinalOutput(drainRes.messages), "drained-line");

				// 2b. Continuous post-exit spam cannot starve postExitMaxDrainMs and still reaps grandchild.
				const spamPidFile = path.join(tmp, "gc-spam.pid");
				const spamPi = path.join(tmp, "drain-spam.mjs");
				fs.writeFileSync(
					spamPi,
					`
import fs from "node:fs";
import { spawn } from "node:child_process";
const pidFile = ${JSON.stringify(spamPidFile)};
const gcCode = "const fs = require('node:fs'); fs.writeFileSync(" + JSON.stringify(pidFile) + ", String(process.pid)); setInterval(() => { process.stdout.write(" + JSON.stringify("noise\\n") + "); process.stderr.write(" + JSON.stringify("err\\n") + "); }, 1);";
spawn(process.execPath, ["-e", gcCode], { stdio: "inherit" });
const wait = () => {
  if (!fs.existsSync(pidFile)) { setTimeout(wait, 10); return; }
  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "spam-ok" }] } }) + "\\n");
  process.exit(0);
};
wait();
`,
				);
				const spamStart = performance.now();
				const spamRes = await runSingleAgent({
					pi,
					dispatchDefaults: { contextTrusted: true },
					resolvedAgent: resolved,
					agentName: "research",
					task: "spam",
					options: {
						invocation: (args) => ({ command: process.execPath, args: [spamPi, ...args] }),
						timeoutMs: 5_000,
						postExitGraceMs: 100,
						postExitMaxDrainMs: 250,
					},
				});
				assert.equal(spamRes.status, "completed");
				assert.equal(getFinalOutput(spamRes.messages), "spam-ok");
				assert.ok(performance.now() - spamStart < 2_000, "continuous post-exit output must not starve maxDrainTimer");
				assert.equal(await waitForDead(Number.parseInt(fs.readFileSync(spamPidFile, "utf8"), 10)), true);

				// 3. External SIGKILL on child with surviving grandchild still reaps the process group.
				const extPidFile = path.join(tmp, "gc-ext.pid");
				const extPi = path.join(tmp, "ext-sigkill.mjs");
				fs.writeFileSync(
					extPi,
					`
import fs from "node:fs";
import { spawn } from "node:child_process";
const gcCode = "const fs = require('node:fs'); fs.writeFileSync(" + JSON.stringify(${JSON.stringify(extPidFile)}) + ", String(process.pid)); setInterval(() => {}, 1000);";
spawn(process.execPath, ["-e", gcCode], { stdio: "ignore" });
const wait = () => {
  if (!fs.existsSync(${JSON.stringify(extPidFile)})) { setTimeout(wait, 10); return; }
  process.kill(process.pid, "SIGKILL");
};
wait();
setInterval(() => {}, 1000);
`,
				);
				const extRes = await runSingleAgent({
					pi,
					dispatchDefaults: { contextTrusted: true },
					resolvedAgent: resolved,
					agentName: "research",
					task: "ext",
					options: {
						invocation: (args) => ({ command: process.execPath, args: [extPi, ...args] }),
						postExitGraceMs: 100,
					},
				});
				assert.equal(extRes.status, "failed");
				assert.equal(extRes.terminationSignal, "SIGKILL");
				assert.equal(await waitForDead(Number.parseInt(fs.readFileSync(extPidFile, "utf8"), 10)), true);
			});
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("bounds oversized stdout lines, classifies exit-0 stopReason errors/aborts, and handles ENOENT spawns", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-runner-edge-"));
		try {
			await withEnv({ PI_CODING_AGENT_DIR: path.join(tmp, "empty-agent") }, async () => {
				const pi = { appendUsage() {} } as unknown as ExtensionAPI;
				const resolved = resolveAgent(tmp, "user", "research");

				const edgePi = path.join(tmp, "edge-pi.mjs");
				fs.writeFileSync(
					edgePi,
					`
const task = process.argv[process.argv.length - 1] || "";
if (task.includes("BIG_LINE")) {
  process.stdout.write("x".repeat(4096) + "\\n");
  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "after-big" }] } }) + "\\n");
  process.stdout.write("y".repeat(2048));
} else if (task.includes("STOP_ERROR")) {
  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "provider boom", content: [] } }) + "\\n");
} else if (task.includes("STOP_ABORT")) {
  process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "aborted", errorMessage: "stopped", content: [] } }) + "\\n");
}
`,
				);
				const invocation = (args: string[]) => ({ command: process.execPath, args: [edgePi, ...args] });

				const bigLineRes = await runSingleAgent({
					pi,
					dispatchDefaults: { contextTrusted: true },
					resolvedAgent: resolved,
					agentName: "research",
					task: "BIG_LINE",
					options: { invocation, maxStdoutLineBytes: 512 },
				});
				assert.equal(bigLineRes.status, "completed");
				assert.equal(getFinalOutput(bigLineRes.messages), "after-big");
				assert.equal(bigLineRes.messages.length, 1);

				const stopErrRes = await runSingleAgent({
					pi,
					dispatchDefaults: { contextTrusted: true },
					resolvedAgent: resolved,
					agentName: "research",
					task: "STOP_ERROR",
					options: { invocation },
				});
				assert.equal(stopErrRes.exitCode, 0);
				assert.equal(stopErrRes.status, "failed");
				assert.equal(formatFailureStatus(stopErrRes), "error");
				assert.equal(stopErrRes.errorMessage, "provider boom");

				const stopAbortRes = await runSingleAgent({
					pi,
					dispatchDefaults: { contextTrusted: true },
					resolvedAgent: resolved,
					agentName: "research",
					task: "STOP_ABORT",
					options: { invocation },
				});
				assert.equal(stopAbortRes.exitCode, 0);
				assert.equal(stopAbortRes.status, "aborted");
				assert.equal(formatFailureStatus(stopAbortRes), "aborted");

				const enoentRes = await runSingleAgent({
					pi,
					dispatchDefaults: { contextTrusted: true },
					resolvedAgent: resolved,
					agentName: "research",
					task: "missing-bin",
					options: { invocation: () => ({ command: path.join(tmp, "does-not-exist-pi"), args: [] }) },
				});
				assert.equal(enoentRes.status, "failed");
				assert.match(enoentRes.errorMessage ?? "", /Failed to spawn subagent/);
			});
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});
