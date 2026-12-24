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
					cwd: ROOT,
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
	it("loads the package via pi --mode rpc and registers subagent, web_search, and web_fetch", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cli-smoke-"));
		try {
			const agentDir = path.join(tmp, "agent");
			fs.mkdirSync(agentDir, { recursive: true });
			const { code, stdout, stderr, outJson } = await runPiRpcProbe(
				agentDir,
				[
					'import * as fs from "node:fs";',
					'import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";',
					"export default function (pi: ExtensionAPI) {",
					'	pi.on("session_start", () => {',
					"		fs.writeFileSync(process.env.PI_SMOKE_OUT!, JSON.stringify(pi.getAllTools().map((t) => t.name)));",
					"	});",
					"}",
					"",
				].join("\n"),
			);
			assert.equal(code, 0, `pi exited with ${code}; stderr:\n${stderr}`);
			assert.doesNotMatch(stderr, /failed to load extension|\berror:/i);

			const stateLine = stdout
				.split("\n")
				.map((line) => line.trim())
				.find((line) => line.startsWith("{"));
			assert.ok(stateLine, `expected JSON RPC response on stdout; got:\n${stdout}`);
			const parsed = JSON.parse(stateLine) as { id?: string; command?: string; success?: boolean };
			assert.equal(parsed.id, "smoke");
			assert.equal(parsed.command, "get_state");
			assert.equal(parsed.success, true);

			for (const expected of ["subagent", "web_search", "web_fetch"]) {
				assert.ok(outJson.includes(expected), `missing tool ${expected} in ${outJson.join(", ")}`);
			}
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("matches real Pi parseFrontmatter, truncateHead, and --tools air-gap contracts", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cli-contracts-"));
		try {
			const agentDir = path.join(tmp, "agent");
			const agentsDir = path.join(agentDir, "agents");
			fs.mkdirSync(agentsDir, { recursive: true });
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
					'import { parseFrontmatter, truncateHead, type ExtensionAPI } from "@earendil-works/pi-coding-agent";',
					`import { discoverAgents } from ${JSON.stringify(agentsModuleUrl)};`,
					"export default function (pi: ExtensionAPI) {",
					'	pi.on("session_start", () => {',
					'		const raw = "---\\nname: a\\ndescription: first line\\n  second line\\ntools:\\n  - read\\n  - grep\\nmodel:\\n---\\nbody\\n";',
					"		const parsed = parseFrontmatter(raw);",
					'		const trunc = truncateHead("a".repeat(60_000));',
					'		const discovered = discoverAgents(process.cwd(), "user").agents.find((a) => a.name === "supagent-probe");',
					"		fs.writeFileSync(process.env.PI_SMOKE_OUT!, JSON.stringify({",
					"			active: pi.getActiveTools(),",
					"			all: pi.getAllTools().map((t) => t.name),",
					"			parsed,",
					"			trunc,",
					"			discovered: discovered ? { name: discovered.name, tools: discovered.tools, model: discovered.model ?? null } : null,",
					"		}));",
					"	});",
					"}",
					"",
				].join("\n"),
				["--tools", "read,grep,find,ls", "--exclude-tools", "subagent"],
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
			assert.deepEqual(outJson.discovered, { name: "supagent-probe", tools: ["read", "grep"], model: null });
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});
