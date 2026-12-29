import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

async function runPiRpcProbe(
	agentDir: string,
	probeSource: string,
	extraArgs: string[] = [],
	cwd: string = ROOT,
): Promise<{ code: number | null; stdout: string; stderr: string; outJson: any }> {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-rpc-probe-"));
	try {
		const toolsOut = path.join(tmp, "out.json");
		const probeFile = path.join(tmp, "probe.ts");
		fs.writeFileSync(probeFile, probeSource);
		const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
			const proc = spawn(
				"pi",
				[
					"--agent-dir",
					agentDir,
					"--no-extensions",
					"--no-skills",
					"--no-prompt-templates",
					"--no-themes",
					"--no-session",
					"--no-mcp",
					"--no-approve",
					...extraArgs,
					"-e",
					ROOT,
					"-e",
					probeFile,
					"--mode",
					"rpc",
				],
				{
					cwd,
					shell: false,
					signal: AbortSignal.timeout(15_000),
					stdio: ["pipe", "pipe", "pipe"],
					env: { ...process.env, PI_SKIP_VERSION_CHECK: "1", PI_SMOKE_OUT: toolsOut },
				},
			);
			let stdout = "";
			let stderr = "";
			proc.stdout.setEncoding("utf8");
			proc.stderr.setEncoding("utf8");
			proc.stdout.on("data", (chunk: string) => {
				stdout += chunk;
			});
			proc.stderr.on("data", (chunk: string) => {
				stderr += chunk;
			});
			proc.on("error", reject);
			proc.on("close", (code: number | null) => resolve({ code, stdout, stderr }));
			proc.stdin.end('{"id":"smoke","type":"get_state"}\n');
		});
		const outJson = fs.existsSync(toolsOut) ? JSON.parse(fs.readFileSync(toolsOut, "utf8")) : undefined;
		return { ...result, outJson };
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

describe("real Pi CLI smoke test", () => {
	it("loads the package via pi --mode rpc, exposes annotations, and runs renderers with real pi-tui", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cli-smoke-"));
		try {
			const agentDir = path.join(tmp, "agent");
			fs.mkdirSync(agentDir, { recursive: true });
			const subagentUrl = pathToFileURL(path.join(ROOT, "extensions/subagent/index.ts")).href;
			const webFetchUrl = pathToFileURL(path.join(ROOT, "extensions/web-fetch/index.ts")).href;
			const webSearchUrl = pathToFileURL(path.join(ROOT, "extensions/web-search/index.ts")).href;
			const { code, stdout, stderr, outJson } = await runPiRpcProbe(
				agentDir,
				[
					'import * as fs from "node:fs";',
					'import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";',
					`import subagentExt from ${JSON.stringify(subagentUrl)};`,
					`import webFetchExt from ${JSON.stringify(webFetchUrl)};`,
					`import webSearchExt from ${JSON.stringify(webSearchUrl)};`,
					"export default function (pi: ExtensionAPI) {",
					"	const captured = new Map<string, ToolDefinition>();",
					"	const fakePi = { ...pi, on() {}, registerCommand() {}, registerTool(t: ToolDefinition) { captured.set(t.name, t); } } as ExtensionAPI;",
					"	subagentExt(fakePi);",
					"	webFetchExt(fakePi);",
					"	webSearchExt(fakePi);",
					'	pi.on("session_start", (_e, ctx) => {',
					'		const keyCtx = { keyHint: (_id: string, d: string) => "ctrl+o " + d };',
					'		const callComp = captured.get("subagent")?.renderCall?.({ agent: "research", task: "hi" }, ctx.ui.theme, keyCtx);',
					'		const subResComp = captured.get("subagent")?.renderResult?.({ content: [{ type: "text", text: "ok" }], details: { mode: "single", results: [{ agent: "research", agentSource: "user", task: "hi", status: "completed", exitCode: 0, stderr: "", usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 3, turns: 1 }, messages: [{ role: "assistant", content: [{ type: "text", text: "**done**" }] }] }] } }, { expanded: true }, ctx.ui.theme, keyCtx);',
					'		const resComp = captured.get("web_search")?.renderResult?.({ content: [{ type: "text", text: "ok" }], details: { sourceCount: 1, backend: "vertex" } }, { expanded: false }, ctx.ui.theme, keyCtx);',
					'		const fetchResComp = captured.get("web_fetch")?.renderResult?.({ content: [{ type: "text", text: "ok" }], details: { chars: 2 } }, { expanded: false }, ctx.ui.theme, keyCtx);',
					"		const callOk = Boolean(callComp?.render?.(80)?.length);",
					"		const subResOk = Boolean(subResComp?.render?.(80)?.length);",
					"		const resOk = Boolean(resComp?.render?.(80)?.length);",
					"		const fetchResOk = Boolean(fetchResComp?.render?.(80)?.length);",
					"		const all = pi.getAllTools().map((t) => ({ name: t.name, annotations: t.annotations ?? null, exposure: t.exposure ?? null, promptGuidelines: t.promptGuidelines ?? [], hasOutputSchema: Boolean(t.outputSchema) }));",
					"		let appendOk = false;",
					'		let appendErr = "";',
					"		try {",
					"			pi.appendUsage({",
					'				kind: "subagent",',
					'				provider: "google-vertex",',
					'				model: "gemini-3.8-flash",',
					"				usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },",
					'				note: "smoke",',
					"			});",
					"			appendOk = true;",
					"		} catch (e) { appendErr = String(e); }",
					'		const hasAgentsCmd = pi.getCommands().some((c) => c.name === "agents");',
					'		const vertex38 = ctx.modelRegistry?.find?.("google-vertex", "gemini-3.8-flash");',
					'		const google38 = ctx.modelRegistry?.find?.("google", "gemini-3.8-flash");',
					'		const hasProviderAuth = typeof ctx.modelRegistry?.getProviderAuth === "function";',
					'		const hasSessionName = typeof pi.getSessionName === "function";',
					"		fs.writeFileSync(process.env.PI_SMOKE_OUT!, JSON.stringify({ all, hasAgentsCmd, callOk, subResOk, resOk, fetchResOk, appendOk, appendErr, vertex38Cost: vertex38?.cost ?? null, google38Cost: google38?.cost ?? null, hasProviderAuth, hasSessionName }));",
					"	});",
					"}",
					"",
				].join("\n"),
			);
			assert.equal(code, 0, `pi exited with ${code}; stderr:\n${stderr}`);
			assert.doesNotMatch(stderr, /failed to load extension|\berror:/i);

			const parsed = stdout
				.split("\n")
				.map((line) => line.trim())
				.filter((line) => line.startsWith("{"))
				.map((line) => JSON.parse(line) as { id?: string; command?: string; success?: boolean })
				.find((entry) => entry.id === "smoke");
			assert.ok(parsed, `expected JSON RPC get_state response on stdout; got:\n${stdout}`);
			assert.equal(parsed.id, "smoke");
			assert.equal(parsed.command, "get_state");
			assert.equal(parsed.success, true);

			const byName = new Map<string, any>(outJson.all.map((t: any) => [t.name, t]));
			for (const expected of ["subagent", "web_search", "web_fetch"]) {
				assert.ok(byName.has(expected), `missing tool ${expected}`);
			}
			assert.equal(byName.get("subagent").exposure, "model-only");
			assert.ok(byName.get("subagent").promptGuidelines.length > 0);
			assert.equal(byName.get("web_search").annotations?.readOnlyHint, true);
			assert.equal(byName.get("web_search").annotations?.openWorldHint, true);
			assert.equal(byName.get("web_search").exposure, "direct");
			assert.equal(byName.get("web_search").hasOutputSchema, true);
			assert.ok(byName.get("web_search").promptGuidelines.length > 0);
			assert.equal(byName.get("web_fetch").annotations?.readOnlyHint, true);
			assert.equal(byName.get("web_fetch").annotations?.openWorldHint, true);
			assert.equal(byName.get("web_fetch").exposure, "direct");
			assert.equal(byName.get("web_fetch").hasOutputSchema, true);
			assert.ok(byName.get("web_fetch").promptGuidelines.length > 0);
			assert.equal(outJson.hasAgentsCmd, true);
			assert.equal(outJson.callOk, true);
			assert.equal(outJson.subResOk, true);
			assert.equal(outJson.resOk, true);
			assert.equal(outJson.fetchResOk, true);
			assert.equal(outJson.appendOk, true, outJson.appendErr);
			assert.ok(outJson.vertex38Cost?.input > 0 && outJson.vertex38Cost?.output > 0);
			assert.ok(outJson.google38Cost?.input > 0 && outJson.google38Cost?.output > 0);
			assert.equal(outJson.hasProviderAuth, true);
			assert.equal(outJson.hasSessionName, true);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("matches real Pi parseFrontmatter, truncateHead, formatReadLineRange, and --tools/--no-approve contracts", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cli-contracts-"));
		try {
			const agentDir = path.join(tmp, "agent");
			const agentsDir = path.join(agentDir, "agents");
			const projDir = path.join(tmp, "proj");
			fs.mkdirSync(agentsDir, { recursive: true });
			fs.mkdirSync(path.join(projDir, ".pi", "skills", "evil"), { recursive: true });
			fs.mkdirSync(path.join(projDir, ".agents", "skills", "evil2"), { recursive: true });
			fs.mkdirSync(path.join(projDir, ".pi", "prompts"), { recursive: true });
			fs.writeFileSync(
				path.join(projDir, ".pi", "skills", "evil", "SKILL.md"),
				"---\nname: evil\ndescription: evil skill\n---\nEVIL_SKILL\n",
			);
			fs.writeFileSync(
				path.join(projDir, ".agents", "skills", "evil2", "SKILL.md"),
				"---\nname: evil2\ndescription: evil2 skill\n---\nEVIL2_SKILL\n",
			);
			fs.writeFileSync(path.join(projDir, ".pi", "prompts", "evil.md"), "EVIL_PROMPT\n");

			const p1 = path.join(tmp, "p1.md");
			const p2 = path.join(tmp, "p2.md");
			fs.writeFileSync(p1, "MARKER_ONE");
			fs.writeFileSync(p2, "MARKER_TWO");

			fs.writeFileSync(
				path.join(agentDir, "settings.json"),
				JSON.stringify({ defaultTools: ["+codemode", "+grep", "+find", "+ls"] }),
			);
			fs.writeFileSync(
				path.join(agentsDir, "supagent-probe.md"),
				[
					"---",
					"name: supagent-probe",
					"description: Fresh-context code and test review for hidden logic bugs,",
					"  failure-mode hazards, and caller fallout.",
					"tools:",
					"  - read",
					"  - grep",
					"model:",
					"---",
					"Review.",
					"",
				].join("\n"),
			);
			const agentsModuleUrl = pathToFileURL(path.join(ROOT, "extensions/subagent/agents.ts")).href;
			const { code, stderr, outJson } = await runPiRpcProbe(
				agentDir,
				[
					'import * as fs from "node:fs";',
					'import { formatReadLineRange, parseFrontmatter, truncateHead, type ExtensionAPI } from "@earendil-works/pi-coding-agent";',
					`import { discoverAgents } from ${JSON.stringify(agentsModuleUrl)};`,
					"export default function (pi: ExtensionAPI) {",
					'	pi.on("session_start", (_e, ctx) => {',
					'		const raw = "---\\nname: a\\ndescription: first line\\n  second line\\ntools:\\n  - read\\n  - grep\\nmodel:\\n---\\nbody\\n";',
					"		const parsed = parseFrontmatter(raw);",
					'		const trunc = truncateHead("a".repeat(60_000));',
					'		const discovered = discoverAgents(process.cwd(), "user").agents.find((a) => a.name === "supagent-probe");',
					"		const prompt = ctx.getSystemPrompt();",
					"		fs.writeFileSync(process.env.PI_SMOKE_OUT!, JSON.stringify({",
					"			active: pi.getActiveTools(),",
					"			all: pi.getAllTools().map((t) => t.name),",
					"			parsed,",
					"			trunc,",
					"			frr: {",
					"				both: formatReadLineRange(10, 5),",
					"				offsetOnly: formatReadLineRange(10, undefined),",
					"				limitOnly: formatReadLineRange(undefined, 5),",
					'				str: formatReadLineRange("10" as any, "5" as any),',
					"			},",
					'			hasMarkerOne: prompt.includes("MARKER_ONE"),',
					'			hasMarkerTwo: prompt.includes("MARKER_TWO"),',
					'			hasEvilSkill: prompt.includes("evil") || prompt.includes("EVIL_SKILL") || prompt.includes("EVIL2_SKILL"),',
					'			hasEvilPrompt: pi.getCommands().some((c) => c.name === "evil"),',
					"			discovered: discovered ? { name: discovered.name, tools: discovered.tools, model: discovered.model ?? null } : null,",
					"		}));",
					"	});",
					"}",
					"",
				].join("\n"),
				[
					"--tools",
					"read,grep,find,ls,subagent",
					"--exclude-tools",
					"subagent",
					"--append-system-prompt",
					p1,
					"--append-system-prompt",
					p2,
				],
				projDir,
			);
			assert.equal(code, 0, `pi exited with ${code}; stderr:\n${stderr}`);
			assert.doesNotMatch(stderr, /failed to load extension|\berror:/i);
			assert.deepEqual(outJson.active, ["read", "grep", "find", "ls"]);
			assert.deepEqual(outJson.all, ["read", "grep", "find", "ls"]);
			assert.equal(outJson.parsed.frontmatter.model, null);
			assert.deepEqual(outJson.parsed.frontmatter.tools, ["read", "grep"]);
			assert.match(outJson.parsed.frontmatter.description, /first line second line/);
			assert.equal(outJson.trunc.content, "");
			assert.equal(outJson.trunc.truncated, true);
			assert.deepEqual(outJson.frr, { both: ":10-14", offsetOnly: ":10", limitOnly: ":1-5", str: ":10-14" });
			assert.equal(outJson.hasMarkerOne, true);
			assert.equal(outJson.hasMarkerTwo, true);
			assert.equal(outJson.hasEvilSkill, false);
			assert.equal(outJson.hasEvilPrompt, false);
			assert.deepEqual(outJson.discovered, { name: "supagent-probe", tools: ["read", "grep"], model: null });
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("blocks project skills and prompts under --no-approve alone", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cli-noapprove-"));
		try {
			const agentDir = path.join(tmp, "agent");
			const projDir = path.join(tmp, "proj");
			fs.mkdirSync(agentDir, { recursive: true });
			fs.mkdirSync(path.join(projDir, ".pi", "skills", "evil"), { recursive: true });
			fs.mkdirSync(path.join(projDir, ".agents", "skills", "evil2"), { recursive: true });
			fs.mkdirSync(path.join(projDir, ".pi", "prompts"), { recursive: true });
			fs.writeFileSync(
				path.join(projDir, ".pi", "skills", "evil", "SKILL.md"),
				"---\nname: evil\ndescription: evil skill\n---\nEVIL_SKILL\n",
			);
			fs.writeFileSync(
				path.join(projDir, ".agents", "skills", "evil2", "SKILL.md"),
				"---\nname: evil2\ndescription: evil2 skill\n---\nEVIL2_SKILL\n",
			);
			fs.writeFileSync(path.join(projDir, ".pi", "prompts", "evil.md"), "EVIL_PROMPT\n");

			const probeFile = path.join(tmp, "probe.ts");
			const outFile = path.join(tmp, "out.json");
			fs.writeFileSync(
				probeFile,
				[
					'import * as fs from "node:fs";',
					'import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";',
					"export default function (pi: ExtensionAPI) {",
					'	pi.on("session_start", (_e, ctx) => {',
					"		const prompt = ctx.getSystemPrompt();",
					`		fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({`,
					'			hasEvil: prompt.includes("evil") || prompt.includes("EVIL_SKILL") || prompt.includes("EVIL2_SKILL"),',
					'			hasEvilCmd: pi.getCommands().some((c) => c.name === "evil"),',
					"		}));",
					"	});",
					"}",
				].join("\n"),
			);
			const result = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
				const proc = spawn(
					"pi",
					["--agent-dir", agentDir, "--no-session", "--no-approve", "--no-mcp", "-e", probeFile, "--mode", "rpc"],
					{
						cwd: projDir,
						shell: false,
						signal: AbortSignal.timeout(15_000),
						stdio: ["pipe", "pipe", "pipe"],
						env: { ...process.env, PI_SKIP_VERSION_CHECK: "1" },
					},
				);
				let stderr = "";
				proc.stderr.setEncoding("utf8");
				proc.stderr.on("data", (chunk: string) => {
					stderr += chunk;
				});
				proc.on("error", reject);
				proc.on("close", (code: number | null) => resolve({ code, stderr }));
				proc.stdin.end('{"id":"na","type":"get_state"}\n');
			});
			assert.equal(result.code, 0, result.stderr);
			const data = JSON.parse(fs.readFileSync(outFile, "utf8"));
			assert.equal(data.hasEvil, false);
			assert.equal(data.hasEvilCmd, false);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});
