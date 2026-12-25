import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatToolCall, renderSubagentCall, renderSubagentResult } from "../extensions/subagent/render.ts";
import { createResult, type SingleResult } from "../extensions/subagent/utils.ts";
import { THEME } from "./helpers.ts";

describe("subagent rendering", () => {
	it("renders streaming/incomplete calls and built-in/compact tool calls safely", () => {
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
			formatToolCall("custom", { _truncated: '{"big":"value\x1b[31m"}' }, (_c, t) => t),
			'custom {"big":"value"}',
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
			formatToolCall("write", { path: "a.txt", lineCount: 42 }, (_c, t) => t),
			"write a.txt (42 lines)",
		);
		assert.equal(
			formatToolCall("write", { path: "a.txt", content: "1\n2\n3" }, (_c, t) => t),
			"write a.txt (3 lines)",
		);
		assert.equal(
			formatToolCall("bash", { command: "\x1b[31mrm\x1b[0m\u202e test" }, (_c, t) => t),
			"$ rm test",
		);
		assert.equal(
			formatToolCall("read", { path: "a.ts", offset: 2, limit: 5 }, (_c, t) => t),
			"read a.ts:2-6",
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
	});

	it("styles error fallbacks, shows running placeholders, clips collapsed errors, and avoids stale stopReason", () => {
		const fgCalls: Array<{ color: string; text: string }> = [];
		const spyTheme = {
			fg: (color: string, text: string) => {
				fgCalls.push({ color, text });
				return text;
			},
			bold: (text: string) => text,
		};

		const fallbackErr = renderSubagentResult(
			{ content: [{ type: "text", text: "Invalid agentScope" }], details: undefined, isError: true },
			false,
			spyTheme,
		);
		assert.equal((fallbackErr as any).text, "Invalid agentScope");
		assert.ok(fgCalls.some((c) => c.color === "error" && c.text === "Invalid agentScope"));

		fgCalls.length = 0;
		const contextErr = renderSubagentResult(
			{ content: [{ type: "text", text: "Scoped error" }], details: undefined },
			false,
			spyTheme,
			{ keyHint: (_id, desc) => desc, isError: true },
		);
		assert.equal((contextErr as any).text, "Scoped error");
		assert.ok(fgCalls.some((c) => c.color === "error" && c.text === "Scoped error"));

		const reusableCall = renderSubagentCall({ agent: "research", task: "first" }, THEME);
		const reusedCall = renderSubagentCall({ agent: "worker", task: "second" }, THEME, {
			keyHint: (_id, desc) => desc,
			lastComponent: reusableCall,
		});
		assert.equal(reusedCall, reusableCall);
		assert.match(reusedCall.text, /worker/);

		const runningSingle = renderSubagentResult(
			{
				content: [{ type: "text", text: "(running...)" }],
				details: { mode: "single", results: [createResult("worker", "run", "running")] },
			},
			false,
			THEME,
		);
		assert.match((runningSingle as any).text, /\(running\.\.\.\)/);

		const longStderr = `${"x".repeat(200)}\nsecond line\x1b]8;;https://evil.test\x07`;
		const failed: SingleResult = {
			...createResult("worker", "do work", "failed"),
			stopReason: "toolUse",
			stderr: longStderr,
		};
		const rendered = renderSubagentResult(
			{ content: [{ type: "text", text: "fail" }], details: { mode: "single", results: [failed] } },
			false,
			THEME,
			{ keyHint: (_id, desc) => `ctrl+o ${desc}` },
		);
		assert.doesNotMatch((rendered as any).text, /\[toolUse\]/);
		assert.doesNotMatch((rendered as any).text, /\x1b|second line/);
		assert.match((rendered as any).text, /\[failed\]/);
		assert.match((rendered as any).text, /x{120}\.\.\./);
		assert.match((rendered as any).text, /\(ctrl\+o to expand\)/);
	});

	it("renders single, chain, and parallel collapsed/expanded views and marks all-failed parallel as ✗", () => {
		const failedWithPriorCall: SingleResult = {
			...createResult("worker", "step", "failed", { step: 1 }),
			messages: [{ role: "assistant", content: [{ type: "toolCall", name: "read", arguments: { path: "a.ts" } }] }],
			stderr: "late crash stderr\nline two",
		};
		const chainFailedRendered = renderSubagentResult(
			{
				content: [{ type: "text", text: "fail" }],
				details: { mode: "chain", results: [failedWithPriorCall] },
			},
			false,
			THEME,
			{ keyHint: (_id, desc) => `alt+o ${desc}` },
		);
		assert.match((chainFailedRendered as any).text, /\(alt\+o to expand\)/);
		assert.match((chainFailedRendered as any).text, /late crash stderr/);
		assert.doesNotMatch((chainFailedRendered as any).text, /line two/);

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
				details: { mode: "single", results: [multilineSingle] },
			},
			false,
			THEME,
			{ keyHint: (_id, desc) => `alt+o ${desc}`, durationMs: 1_300 },
		);
		assert.match((collapsedMultiline as any).text, /line 1\nline 2\nline 3\n\.\.\./);
		assert.doesNotMatch((collapsedMultiline as any).text, /line 4/);
		assert.match((collapsedMultiline as any).text, /\(alt\+o to expand\)/);
		assert.match((collapsedMultiline as any).text, /2 turns/);
		assert.match((collapsedMultiline as any).text, /1\.3s/);

		const reusedCollapsed = renderSubagentResult(
			{
				content: [{ type: "text", text: "ok" }],
				details: { mode: "single", results: [multilineSingle] },
			},
			false,
			THEME,
			{ keyHint: (_id, desc) => `alt+o ${desc}`, durationMs: 450, lastComponent: collapsedMultiline },
		);
		assert.equal(reusedCollapsed, collapsedMultiline);
		assert.match((reusedCollapsed as any).text, /450ms/);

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

		const runningChild = createResult("worker", "run", "running", { step: 2 });
		const pendingChild = createResult("research", "wait", "pending");
		const okChild: SingleResult = {
			...createResult("research", "scan", "completed", { step: 1 }),
			messages: [{ role: "assistant", content: [{ type: "text", text: "done ok" }] }],
		};
		const runningExpandedChain = renderSubagentResult(
			{ content: [{ type: "text", text: "ok" }], details: { mode: "chain", results: [okChild, runningChild] } },
			true,
			THEME,
		);
		assert.equal("children" in runningExpandedChain, false, "active chain stays collapsed Text to avoid thrash");
		assert.match((runningExpandedChain as any).text, /Step 1: research/);
		assert.match((runningExpandedChain as any).text, /\(running\.\.\.\)/);

		const doneStep2: SingleResult = {
			...createResult("worker", "build", "completed", { step: 2 }),
			messages: [{ role: "assistant", content: [{ type: "text", text: "step 2 ok" }] }],
		};
		const expandedChain = renderSubagentResult(
			{ content: [{ type: "text", text: "ok" }], details: { mode: "chain", results: [okChild, doneStep2] } },
			true,
			THEME,
			{ keyHint: (_id, desc) => desc, durationMs: 2_100 },
		);
		const expandedChainText = (expandedChain as any).children.map((c: any) => c.text ?? "").join("\n");
		assert.match(expandedChainText, /Step 1: research/);
		assert.match(expandedChainText, /Total: 2\.1s/);

		const runningParallel = renderSubagentResult(
			{
				content: [{ type: "text", text: "run" }],
				details: { mode: "parallel", results: [okChild, runningChild, pendingChild] },
			},
			false,
			THEME,
		);
		assert.match((runningParallel as any).text, /1\/3 done, 1 running, 1 pending/);
		assert.match((runningParallel as any).text, /\(running\.\.\.\)/);
		assert.match((runningParallel as any).text, /\(pending\.\.\.\)/);

		const partialParallel = renderSubagentResult(
			{
				content: [{ type: "text", text: "ok" }],
				details: { mode: "parallel", results: [okChild, failedWithPriorCall] },
			},
			true,
			THEME,
		);
		assert.match((partialParallel as any).children.map((c: any) => c.text ?? "").join("\n"), /^◐ parallel 1\/2 tasks/);

		const allFailedParallel = renderSubagentResult(
			{
				content: [{ type: "text", text: "fail" }],
				details: { mode: "parallel", results: [failedWithPriorCall] },
			},
			false,
			THEME,
		);
		assert.match((allFailedParallel as any).text, /^✗ parallel 0\/1 tasks/);
	});
});
