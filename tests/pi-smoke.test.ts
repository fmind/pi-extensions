import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");

describe("real Pi CLI smoke test", () => {
	it("loads the package via pi --mode rpc and registers subagent, web_search, and web_fetch", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cli-smoke-"));
		try {
			const agentDir = path.join(tmp, "agent");
			fs.mkdirSync(agentDir, { recursive: true });
			const toolsOut = path.join(tmp, "tools.json");
			const probeFile = path.join(tmp, "probe.ts");
			fs.writeFileSync(
				probeFile,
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

			assert.equal(result.code, 0, `pi exited with ${result.code}; stderr:\n${result.stderr}`);
			assert.doesNotMatch(result.stderr, /failed to load extension|\berror:/i);

			const stateLine = result.stdout
				.split("\n")
				.map((line) => line.trim())
				.find((line) => line.startsWith("{"));
			assert.ok(stateLine, `expected JSON RPC response on stdout; got:\n${result.stdout}`);
			const parsed = JSON.parse(stateLine) as { id?: string; command?: string; success?: boolean };
			assert.equal(parsed.id, "smoke");
			assert.equal(parsed.command, "get_state");
			assert.equal(parsed.success, true);

			const registeredTools = JSON.parse(fs.readFileSync(toolsOut, "utf8")) as string[];
			for (const expected of ["subagent", "web_search", "web_fetch"]) {
				assert.ok(registeredTools.includes(expected), `missing tool ${expected} in ${registeredTools.join(", ")}`);
			}
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});
