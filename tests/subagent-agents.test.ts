import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { BUILTIN_USER_AGENTS, discoverAgents, isAgentScope, resolveAgent } from "../extensions/subagent/agents.ts";
import { withEnv } from "./helpers.ts";

describe("subagent discovery and validation", () => {
	it("blocks untrusted ancestors, symlinked .pi/agents/files, malformed YAML, and unsafe frontmatter flags", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agents-test-"));
		try {
			await withEnv({ PI_CODING_AGENT_DIR: path.join(tmp, "__empty_user_dir__") }, () => {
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
				assert.equal(isAgentScope("user"), true);
				assert.equal(isAgentScope("project"), true);
				assert.equal(isAgentScope("both"), true);
				assert.equal(isAgentScope("invalid"), false);
				assert.equal(isAgentScope(42), false);
				assert.equal(isAgentScope(null), false);
				assert.deepEqual(discoverAgents(repoLink, "invalid" as any).agents, []);

				const builtinResearch = BUILTIN_USER_AGENTS.find((a) => a.name === "research");
				assert.deepEqual(builtinResearch?.tools, ["read", "grep", "find", "ls"]);

				fs.writeFileSync(path.join(linkDir, "no-tools.md"), "---\nname: no-tools\ndescription: ok\n---\nbody\n");
				const withDefaultTools = discoverAgents(repoLink, "project").agents.find((a) => a.name === "no-tools");
				assert.deepEqual(withDefaultTools?.tools, ["read", "grep", "find", "ls"]);

				const dirLinkRepo = path.join(tmp, "repo-dir-link");
				fs.mkdirSync(path.join(dirLinkRepo, ".git"), { recursive: true });
				fs.mkdirSync(path.join(dirLinkRepo, ".pi"), { recursive: true });
				fs.symlinkSync(linkDir, path.join(dirLinkRepo, ".pi", "agents"));
				assert.deepEqual(discoverAgents(dirLinkRepo, "project").agents, []);

				fs.writeFileSync(
					path.join(linkDir, "huge.md"),
					`---\nname: huge\ndescription: too big\n---\n${"x".repeat(260 * 1024)}\n`,
				);
				assert.equal(
					discoverAgents(repoLink, "project").agents.some((a) => a.name === "huge"),
					false,
				);
				assert.equal(discoverAgents(repoLink, "user").projectAgentsDir, null);
			});
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("scans agent files in deterministic lexicographical order under MAX_AGENT_FILES", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agents-order-"));
		try {
			await withEnv({ PI_CODING_AGENT_DIR: path.join(tmp, "__empty_user_dir__") }, () => {
				const repo = path.join(tmp, "repo");
				fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
				const dir = path.join(repo, ".pi", "agents");
				fs.mkdirSync(dir, { recursive: true });
				for (let i = 70; i >= 1; i--) {
					const name = `agent-${String(i).padStart(2, "0")}`;
					fs.writeFileSync(path.join(dir, `${name}.md`), `---\nname: ${name}\ndescription: ok\n---\nbody\n`);
				}
				const discovered = discoverAgents(repo, "project").agents.map((a) => a.name);
				assert.equal(discovered.length, 64);
				assert.equal(discovered[0], "agent-01");
				assert.equal(discovered[63], "agent-64");
				assert.equal(discovered.includes("agent-65"), false);
			});
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("confines resolveAgent cwd strictly inside workspace boundary", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cwd-test-"));
		try {
			await withEnv({ PI_CODING_AGENT_DIR: path.join(tmp, "__empty_user_dir__") }, () => {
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
			});
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("loads supagents-style YAML, allows @-containing model IDs, and skips SHA-256 hashing for user agents", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-yaml-test-"));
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
					"thinking:",
					"---",
					"Review carefully.",
					"",
				].join("\n"),
			);
			fs.writeFileSync(
				path.join(userAgents, "thinking-reviewer.md"),
				"---\nname: thinking-reviewer\ndescription: think\nthinking: high\n---\nbody\n",
			);
			fs.writeFileSync(
				path.join(userAgents, "bad-thinking.md"),
				"---\nname: bad-thinking\ndescription: invalid\nthinking: ultra\n---\nbody\n",
			);
			fs.writeFileSync(
				path.join(userAgents, "bad-bool-thinking.md"),
				"---\nname: bad-bool-thinking\ndescription: invalid\nthinking: true\n---\nbody\n",
			);
			fs.writeFileSync(
				path.join(userAgents, "bad-flag-thinking.md"),
				"---\nname: bad-flag-thinking\ndescription: invalid\nthinking: --no-mcp\n---\nbody\n",
			);
			fs.writeFileSync(
				path.join(userAgents, "cf-worker.md"),
				"---\nname: cf-worker\ndescription: cf\nmodel: cloudflare-workers-ai/@cf/zai-org/glm-5.3\n---\nbody\n",
			);
			fs.writeFileSync(
				path.join(userAgents, "vertex-claude.md"),
				"---\nname: vertex-claude\ndescription: vertex\nmodel: google-vertex/claude-sonnet-4@20250514\n---\nbody\n",
			);
			fs.writeFileSync(
				path.join(userAgents, "bad-bool-model.md"),
				"---\nname: bad-bool-model\ndescription: invalid\nmodel: true\n---\nbody\n",
			);
			fs.writeFileSync(
				path.join(userAgents, "bad-flag-model.md"),
				"---\nname: bad-flag-model\ndescription: invalid\nmodel: -ne\n---\nbody\n",
			);
			fs.writeFileSync(
				path.join(userAgents, "bad-at-model.md"),
				"---\nname: bad-at-model\ndescription: invalid\nmodel: @/tmp/model\n---\nbody\n",
			);
			await withEnv({ PI_CODING_AGENT_DIR: tmp }, () => {
				const discovered = discoverAgents(tmp, "user").agents;
				const loaded = discovered.find((a) => a.name === "supagent-reviewer");
				assert.ok(loaded, "expected supagents-style agent with bare model: null to load");
				assert.equal(loaded.model, undefined);
				assert.equal(loaded.thinking, undefined);
				assert.equal(loaded.contentSha256, undefined);
				assert.equal(discovered.find((a) => a.name === "thinking-reviewer")?.thinking, "high");
				assert.equal(
					discovered.some(
						(a) => a.name === "bad-thinking" || a.name === "bad-bool-thinking" || a.name === "bad-flag-thinking",
					),
					false,
				);
				assert.deepEqual(loaded.tools, ["read", "grep"]);
				assert.match(loaded.description, /failure-mode hazards/);
				assert.equal(
					discovered.find((a) => a.name === "cf-worker")?.model,
					"cloudflare-workers-ai/@cf/zai-org/glm-5.3",
				);
				assert.equal(
					discovered.find((a) => a.name === "vertex-claude")?.model,
					"google-vertex/claude-sonnet-4@20250514",
				);
				assert.equal(
					discovered.some(
						(a) => a.name === "bad-bool-model" || a.name === "bad-flag-model" || a.name === "bad-at-model",
					),
					false,
				);
			});
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});
