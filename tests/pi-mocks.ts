/**
 * Native Node ESM loader hooks providing lightweight Pi host module mocks for unit tests.
 *
 * Loaded via `node --test --import ./tests/pi-mocks.ts tests/*.test.ts` so extensions import
 * cleanly with zero `node_modules` dependencies.
 */

import { registerHooks } from "node:module";

const VIRTUAL_PREFIX = "pi-mock:";

const MOCK_MODULES: Record<string, string> = {
	typebox: `
export const Type = {
	Object: (props, opts) => ({ type: "object", props, opts }),
	Optional: (schema) => ({ optional: true, schema }),
	String: (opts) => ({ type: "string", opts }),
	Number: (opts) => ({ type: "number", opts }),
	Boolean: (opts) => ({ type: "boolean", opts }),
	Array: (items, opts) => ({ type: "array", items, opts }),
};
`,
	"@earendil-works/pi-agent-core": "export {};",
	"@earendil-works/pi-ai": `
export function StringEnum(values, opts) {
	return { type: "string", enum: values, opts };
}
`,
	"@earendil-works/pi-tui": `
export class Text {
	constructor(text, paddingX = 0, paddingY = 0) {
		this.text = text;
		this.paddingX = paddingX;
		this.paddingY = paddingY;
	}
	setText(text) {
		this.text = text;
	}
}
export class Container {
	constructor() {
		this.children = [];
	}
	addChild(child) {
		this.children.push(child);
	}
}
export class Markdown {
	constructor(text, paddingX = 0, paddingY = 0, theme = undefined) {
		this.text = text;
		this.paddingX = paddingX;
		this.paddingY = paddingY;
		this.theme = theme;
	}
}
export class Spacer {
	constructor(lines = 1) {
		this.lines = lines;
	}
}
`,
	"@earendil-works/pi-coding-agent": `
import * as os from "node:os";
import * as path from "node:path";

export const CONFIG_DIR_NAME = ".pi";
export const DEFAULT_MAX_BYTES = 50 * 1024;
export const DEFAULT_MAX_LINES = 2000;

export function getAgentDir() {
	return process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
}

export function parseFrontmatter(content) {
	const match = content.match(/^---\\r?\\n([\\s\\S]*?)\\r?\\n---(?:\\r?\\n([\\s\\S]*))?$/);
	if (!match) return { frontmatter: {}, body: content };
	const rawYaml = match[1];
	const body = match[2] ?? "";
	const frontmatter = {};
	const parseScalar = (val) => {
		if (val === "" || val === "null" || val === "~") return null;
		if (val === "true") return true;
		if (val === "false") return false;
		if (/^-?\\d+(?:\\.\\d+)?$/.test(val)) return Number(val);
		if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
			return val.slice(1, -1);
		}
		return val;
	};
	let currentKey = null;
	let inBlockList = false;
	for (const line of rawYaml.split(/\\r?\\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const isIndented = /^\\s+/.test(line);
		if (isIndented && currentKey !== null) {
			if (trimmed.startsWith("- ")) {
				if (!Array.isArray(frontmatter[currentKey])) {
					if (frontmatter[currentKey] !== null) throw new Error("Invalid YAML list item: " + line);
					frontmatter[currentKey] = [];
				}
				frontmatter[currentKey].push(parseScalar(trimmed.slice(2).trim()));
				inBlockList = true;
				continue;
			}
			if (!inBlockList && typeof frontmatter[currentKey] === "string") {
				frontmatter[currentKey] += " " + trimmed;
				continue;
			}
			throw new Error("Invalid YAML line: " + line);
		}
		inBlockList = false;
		const colon = trimmed.indexOf(":");
		if (colon <= 0) throw new Error("Invalid YAML line: " + line);
		const key = trimmed.slice(0, colon).trim();
		const val = trimmed.slice(colon + 1).trim();
		currentKey = key;
		if (val.startsWith("[")) {
			if (!val.endsWith("]")) throw new Error("Unclosed YAML array: " + line);
			const inner = val.slice(1, -1).trim();
			frontmatter[key] = inner ? inner.split(",").map((item) => parseScalar(item.trim())) : [];
		} else {
			frontmatter[key] = parseScalar(val);
		}
	}
	return { frontmatter, body };
}

export function formatReadLineRange(offset, limit) {
	const parsePosInt = (v) => {
		if (typeof v === "number" && Number.isFinite(v)) return v > 0 ? Math.trunc(v) : undefined;
		if (typeof v === "string" && v.trim() !== "") {
			const n = Number(v);
			if (Number.isFinite(n) && n > 0) return Math.trunc(n);
		}
		return undefined;
	};
	const start = parsePosInt(offset);
	const count = parsePosInt(limit);
	if (start !== undefined && count !== undefined) return ":" + start + "-" + (start + count - 1);
	if (start !== undefined) return ":" + start;
	if (count !== undefined) return ":1-" + count;
	return "";
}

export function getMarkdownTheme() {
	return {};
}

export function truncateHead(text, opts = {}) {
	const maxLines = opts.maxLines ?? DEFAULT_MAX_LINES;
	const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
	const totalBytes = Buffer.byteLength(text, "utf8");
	const lines = text.split("\\n");
	if (lines.length <= maxLines && totalBytes <= maxBytes) {
		return { content: text, truncated: false, totalBytes, outputBytes: totalBytes };
	}
	const kept = [];
	let bytes = 0;
	for (const line of lines.slice(0, maxLines)) {
		const sep = kept.length > 0 ? 1 : 0;
		const lineBytes = Buffer.byteLength(line, "utf8");
		if (bytes + sep + lineBytes > maxBytes) {
			if (kept.length === 0) {
				return { content: "", truncated: true, firstLineExceedsLimit: true, totalBytes, outputBytes: 0 };
			}
			break;
		}
		kept.push(line);
		bytes += sep + lineBytes;
	}
	const content = kept.join("\\n");
	return { content, truncated: true, firstLineExceedsLimit: false, totalBytes, outputBytes: Buffer.byteLength(content, "utf8") };
}
`,
};

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier in MOCK_MODULES) {
			return { shortCircuit: true, url: `${VIRTUAL_PREFIX}${specifier}` };
		}
		return nextResolve(specifier, context);
	},
	load(url, context, nextLoad) {
		if (url.startsWith(VIRTUAL_PREFIX)) {
			const name = url.slice(VIRTUAL_PREFIX.length);
			return { shortCircuit: true, format: "module", source: MOCK_MODULES[name] };
		}
		return nextLoad(url, context);
	},
});
