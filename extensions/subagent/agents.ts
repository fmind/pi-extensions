/**
 * Agent discovery and configuration
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { CONFIG_DIR_NAME, getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";

export type AgentScope = "user" | "project" | "both";

export interface AgentConfig {
	name: string;
	description: string;
	tools?: string[];
	model?: string;
	systemPrompt: string;
	source: "user" | "project";
	filePath: string;
}

export interface AgentDiscoveryResult {
	agents: AgentConfig[];
	projectAgentsDir: string | null;
	projectRoot: string | null;
}

const VALID_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const VALID_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
const VALID_TOOL_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

/**
 * Raw agent frontmatter. Values are `unknown` because `parseFrontmatter` runs a
 * real YAML parser, so any scalar or collection can appear here.
 *
 * A type alias rather than an interface: `parseFrontmatter` constrains its
 * parameter to `Record<string, unknown>`, and only an alias picks up the
 * implicit index signature that satisfies it.
 */
type AgentFrontmatter = {
	name?: unknown;
	description?: unknown;
	tools?: unknown;
	model?: unknown;
};

/**
 * Normalize and validate a frontmatter `tools` allowlist.
 *
 * Accepts both YAML string (`read, bash`) and array (`[read, bash]`) forms while rejecting
 * modifier prefixes (`+`, `-`) and wildcards (`*`) so an explicit `tools:` field never silently
 * expands into Pi's default tools.
 */
function parseToolList(value: unknown): { tools?: string[]; invalid?: boolean } {
	if (value === undefined) return {};
	const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : null;
	if (!raw) return { invalid: true };
	const tools: string[] = [];
	for (const entry of raw) {
		if (typeof entry !== "string") return { invalid: true };
		const trimmed = entry.trim();
		if (!trimmed) continue;
		if (!VALID_TOOL_RE.test(trimmed)) return { invalid: true };
		tools.push(trimmed);
	}
	return tools.length > 0 ? { tools } : { invalid: true };
}

function parseModel(value: unknown): { model?: string; invalid?: boolean } {
	if (value === undefined) return {};
	if (typeof value !== "string") return { invalid: true };
	const trimmed = value.trim();
	if (!trimmed) return {};
	return VALID_MODEL_RE.test(trimmed) ? { model: trimmed } : { invalid: true };
}

function isRealDirectory(p: string, allowSymlink: boolean): boolean {
	try {
		return (allowSymlink ? fs.statSync(p) : fs.lstatSync(p)).isDirectory();
	} catch {
		return false;
	}
}

function isStrictlyInside(parentDir: string, candidate: string): boolean {
	const rel = path.relative(parentDir, candidate);
	return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function loadAgentsFromDir(dir: string, source: "user" | "project"): AgentConfig[] {
	const agents: AgentConfig[] = [];

	if (!isRealDirectory(dir, source === "user")) {
		return agents;
	}

	let realDir: string | null = null;
	if (source === "project") {
		try {
			realDir = fs.realpathSync(dir);
		} catch {
			return agents;
		}
	}

	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return agents;
	}

	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		// Reject symlinks in project-local agent dirs so untrusted targets cannot escape the repo boundary.
		if (source === "project" ? !entry.isFile() : !entry.isFile() && !entry.isSymbolicLink()) continue;

		const filePath = path.join(dir, entry.name);
		if (source === "project") {
			try {
				if (!fs.lstatSync(filePath).isFile()) continue;
				if (!realDir || !isStrictlyInside(realDir, fs.realpathSync(filePath))) continue;
			} catch {
				continue;
			}
		}

		let content: string;
		try {
			content = fs.readFileSync(filePath, "utf-8");
		} catch {
			continue;
		}

		let frontmatter: AgentFrontmatter;
		let body: string;
		try {
			({ frontmatter, body } = parseFrontmatter<AgentFrontmatter>(content));
		} catch {
			continue;
		}

		if (
			typeof frontmatter.name !== "string" ||
			!VALID_NAME_RE.test(frontmatter.name) ||
			typeof frontmatter.description !== "string"
		) {
			continue;
		}
		const parsedTools = parseToolList(frontmatter.tools);
		const parsedModel = parseModel(frontmatter.model);
		if (parsedTools.invalid || parsedModel.invalid) {
			continue;
		}

		agents.push({
			name: frontmatter.name,
			description: frontmatter.description,
			tools: parsedTools.tools,
			model: parsedModel.model,
			systemPrompt: body,
			source,
			filePath,
		});
	}

	return agents;
}

function findGitRoot(cwd: string): string | null {
	let currentDir = path.resolve(cwd);
	while (true) {
		if (fs.existsSync(path.join(currentDir, ".git"))) return currentDir;
		const parentDir = path.dirname(currentDir);
		if (parentDir === currentDir) return null;
		currentDir = parentDir;
	}
}

function findNearestProjectAgentsDir(cwd: string): { projectAgentsDir: string | null; projectRoot: string } {
	const resolvedCwd = path.resolve(cwd);
	const boundary = findGitRoot(resolvedCwd) ?? resolvedCwd;
	let currentDir = resolvedCwd;
	while (true) {
		const configDir = path.join(currentDir, CONFIG_DIR_NAME);
		const candidate = path.join(configDir, "agents");
		if (isRealDirectory(configDir, false) && isRealDirectory(candidate, false)) {
			return { projectAgentsDir: candidate, projectRoot: boundary };
		}
		if (currentDir === boundary) return { projectAgentsDir: null, projectRoot: boundary };
		const parentDir = path.dirname(currentDir);
		if (parentDir === currentDir) return { projectAgentsDir: null, projectRoot: boundary };
		currentDir = parentDir;
	}
}

export const BUILTIN_USER_AGENTS: readonly AgentConfig[] = [
	{
		name: "research",
		description: "Read-only codebase and documentation researcher returning concise findings with path:line citations.",
		tools: ["read", "grep", "find", "ls", "web_fetch"],
		systemPrompt: [
			"# Codebase & Docs Researcher",
			"",
			"Investigate the delegated question thoroughly without editing files or running shell commands.",
			"Return a concise, structured summary backed by exact `path:line` references, symbol names, and verified facts.",
			"Flag any missing files or unverified assumptions explicitly.",
		].join("\n"),
		source: "user",
		filePath: "<builtin:research>",
	},
	{
		name: "worker",
		description: "Isolated implementation and verification worker for a scoped coding or test task.",
		tools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
		systemPrompt: [
			"# Scoped Implementation Worker",
			"",
			"Execute the delegated task cleanly within the requested scope.",
			"Inspect live files before editing, keep diffs minimal, run targeted verification checks, and report exact files changed plus command results.",
			"Stop and report clearly if you hit a blocker or scope conflict instead of guessing.",
		].join("\n"),
		source: "user",
		filePath: "<builtin:worker>",
	},
];

export function discoverAgents(cwd: string, scope: AgentScope): AgentDiscoveryResult {
	const userDir = path.join(getAgentDir(), "agents");
	const { projectAgentsDir, projectRoot } = findNearestProjectAgentsDir(cwd);

	if (scope !== "user" && scope !== "project" && scope !== "both") {
		return { agents: [], projectAgentsDir, projectRoot };
	}

	const userAgents = scope === "project" ? [] : loadAgentsFromDir(userDir, "user");
	const projectAgents =
		(scope === "project" || scope === "both") && projectAgentsDir ? loadAgentsFromDir(projectAgentsDir, "project") : [];

	const agentMap = new Map<string, AgentConfig>();

	if (scope === "both") {
		for (const agent of BUILTIN_USER_AGENTS) agentMap.set(agent.name, agent);
		for (const agent of userAgents) agentMap.set(agent.name, agent);
		for (const agent of projectAgents) agentMap.set(agent.name, agent);
	} else if (scope === "user") {
		for (const agent of BUILTIN_USER_AGENTS) agentMap.set(agent.name, agent);
		for (const agent of userAgents) agentMap.set(agent.name, agent);
	} else if (scope === "project") {
		for (const agent of projectAgents) agentMap.set(agent.name, agent);
	}

	return { agents: Array.from(agentMap.values()), projectAgentsDir, projectRoot };
}
