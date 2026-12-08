/**
 * Pure SSRF-guarded HTTPS fetch and HTML readability helpers for the Pi web-search extension.
 */

import { lookup } from "node:dns/promises";
import * as https from "node:https";
import { isIP } from "node:net";

export const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
export const MAX_FETCH_BYTES = 512 * 1024;
export const MAX_FETCH_CHARS = 24_000;
export const MAX_REDIRECTS = 5;

function isPrivateIPv4(ipv4: string): boolean {
	const parts = ipv4.split(".").map(Number);
	if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
		return true;
	}
	const [a, b, c] = parts;
	return (
		a === 0 ||
		a === 10 ||
		a === 127 ||
		(a === 100 && b >= 64 && b <= 127) ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 0 && (c === 0 || c === 2)) ||
		(a === 192 && b === 88 && c === 99) ||
		(a === 192 && b === 168) ||
		(a === 198 && (b === 18 || b === 19)) ||
		(a === 198 && b === 51 && c === 100) ||
		(a === 203 && b === 0 && c === 113) ||
		a >= 224
	);
}

function unwrapMappedIPv4(host: string): string | null {
	const mappedDotted = host.match(/^(?:::|(?:0{1,4}:){5})ffff:(?:0{1,4}:)?(\d+\.\d+\.\d+\.\d+)$/);
	if (mappedDotted?.[1]) {
		return mappedDotted[1];
	}
	const mappedHex = host.match(/^(?:::|(?:0{1,4}:){5})ffff:(?:0{1,4}:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
	if (mappedHex) {
		const hi = Number.parseInt(mappedHex[1], 16);
		const lo = Number.parseInt(mappedHex[2], 16);
		return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
	}
	const compatDotted = host.match(/^(?:::|(?:0{1,4}:){6})(\d+\.\d+\.\d+\.\d+)$/);
	if (compatDotted?.[1]) {
		return compatDotted[1];
	}
	const compatHex = host.match(/^(?:::|(?:0{1,4}:){6})([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
	if (compatHex) {
		const hi = Number.parseInt(compatHex[1], 16);
		const lo = Number.parseInt(compatHex[2], 16);
		return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
	}
	return null;
}

function parseIPv6Hextets(host: string): number[] | null {
	let normalized = host;
	const lastColon = normalized.lastIndexOf(":");
	const tail = normalized.slice(lastColon + 1);
	if (tail.includes(".")) {
		const octets = tail.split(".").map(Number);
		if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
			return null;
		}
		const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
		const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
		normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
	}
	const halves = normalized.split("::");
	if (halves.length > 2) return null;
	const left = halves[0] ? halves[0].split(":") : [];
	const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
	const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
	if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;
	const groups = [...left, ...Array<string>(missing).fill("0"), ...right];
	if (groups.length !== 8) return null;
	const hextets = groups.map((g) => Number.parseInt(g, 16));
	if (hextets.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;
	return hextets;
}

export function isPrivateHost(hostname: string): boolean {
	const host = hostname
		.toLowerCase()
		.replace(/^\[|\]$/g, "")
		.replace(/%.*$/, "")
		.replace(/\.+$/, "");
	if (
		!host ||
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host.endsWith(".local") ||
		host.endsWith(".internal")
	) {
		return true;
	}
	const family = isIP(host);
	if (family === 4) {
		return isPrivateIPv4(host);
	}
	if (family === 6) {
		const mapped = unwrapMappedIPv4(host);
		if (mapped !== null) {
			return isPrivateIPv4(mapped);
		}
		const hextets = parseIPv6Hextets(host);
		if (!hextets) return true;
		const [h0, h1] = hextets as [number, number];
		return (
			h0 === 0 ||
			(h0 === 0x0064 && h1 === 0xff9b) ||
			h0 === 0x0100 ||
			(h0 === 0x2001 && ((h1 & 0xfe00) === 0 || h1 === 0x0db8)) ||
			h0 === 0x2002 ||
			(h0 === 0x3fff && (h1 & 0xf000) === 0) ||
			h0 === 0x5f00 ||
			(h0 & 0xfe00) === 0xfc00 ||
			(h0 & 0xff80) === 0xfe80 ||
			(h0 & 0xff00) === 0xff00
		);
	}
	if (!host.includes(".")) {
		return true;
	}
	return false;
}

const HTML_ENTITIES: Record<string, string> = {
	"&nbsp;": " ",
	"&amp;": "&",
	"&lt;": "<",
	"&gt;": ">",
	"&quot;": '"',
	"&#39;": "'",
};

const SKIP_HTML_TAGS = new Set(["script", "style", "noscript"]);
const BLOCK_HTML_TAGS = new Set([
	"p",
	"div",
	"li",
	"tr",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"section",
	"article",
	"blockquote",
	"pre",
]);

export function htmlToReadableText(html: string): string {
	const out: string[] = [];
	let i = 0;
	let skipTag: string | null = null;
	while (i < html.length) {
		if (skipTag) {
			const closeRe = new RegExp(`</${skipTag}(?=[\\s>])`, "gi");
			closeRe.lastIndex = i;
			const match = closeRe.exec(html);
			if (!match) break;
			const closeGt = html.indexOf(">", match.index + match[0].length);
			if (closeGt === -1) break;
			skipTag = null;
			out.push(" ");
			i = closeGt + 1;
			continue;
		}
		if (html[i] !== "<") {
			const nextLt = html.indexOf("<", i);
			const end = nextLt === -1 ? html.length : nextLt;
			out.push(html.slice(i, end));
			i = end;
			continue;
		}
		if (html.startsWith("<!--", i)) {
			const endComment = html.indexOf("-->", i + 4);
			if (endComment === -1) break;
			out.push(" ");
			i = endComment + 3;
			continue;
		}
		const closeGt = html.indexOf(">", i + 1);
		if (closeGt === -1) break;
		const tagBody = html.slice(i + 1, closeGt).trim();
		const isClose = tagBody.startsWith("/");
		const rawName = (isClose ? tagBody.slice(1) : tagBody).trimStart();
		const nameEnd = rawName.search(/[\s/]/);
		const tagName = (nameEnd === -1 ? rawName : rawName.slice(0, nameEnd)).toLowerCase();
		if (!isClose && SKIP_HTML_TAGS.has(tagName)) {
			skipTag = tagName;
		} else if (tagName === "br" || (isClose && BLOCK_HTML_TAGS.has(tagName))) {
			out.push("\n");
		} else {
			out.push(" ");
		}
		i = closeGt + 1;
	}
	return out
		.join("")
		.replace(/&(?:nbsp|amp|lt|gt|quot|#39);/g, (entity) => HTML_ENTITIES[entity] ?? entity)
		.replace(/[ \t]+/g, " ")
		.replace(/ ?\n ?/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

export interface ValidatedTarget {
	address: string;
	family: 4 | 6;
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(new Error("aborted"));
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(new Error("aborted"));
		signal.addEventListener("abort", onAbort, { once: true });
		promise.then(
			(val) => {
				signal.removeEventListener("abort", onAbort);
				resolve(val);
			},
			(err) => {
				signal.removeEventListener("abort", onAbort);
				reject(err);
			},
		);
	});
}

export async function resolvePublicHttpsTarget(
	url: URL,
	lookupFn: typeof lookup = lookup,
	signal?: AbortSignal,
): Promise<{ targets?: ValidatedTarget[]; error?: string }> {
	if (url.protocol !== "https:") return { error: "web_fetch only allows public https:// URLs." };
	if (url.port && url.port !== "443") return { error: "web_fetch only allows HTTPS port 443." };
	if (url.username || url.password) return { error: "web_fetch rejects URLs containing credentials." };
	if (isPrivateHost(url.hostname)) return { error: "web_fetch only allows public https:// URLs." };
	const host = url.hostname.replace(/^\[|\]$/g, "");
	const directFamily = isIP(host);
	if (directFamily === 4 || directFamily === 6) {
		return { targets: [{ address: host, family: directFamily }] };
	}
	if (signal?.aborted) {
		return { error: `web_fetch aborted while resolving host: ${host}` };
	}
	try {
		const resolved = (await raceWithAbort(lookupFn(host, { all: true, verbatim: true }), signal)) as Array<{
			address: string;
			family: number;
		}>;
		if (resolved.length === 0) {
			return { error: `web_fetch failed to resolve host: ${host}` };
		}
		const targets: ValidatedTarget[] = [];
		for (const entry of resolved) {
			const addrFamily = isIP(entry.address);
			if (addrFamily === 0 || isPrivateHost(entry.address)) {
				return { error: "web_fetch blocked host resolving to a private or reserved IP address." };
			}
			targets.push({ address: entry.address, family: addrFamily });
		}
		return { targets };
	} catch {
		return {
			error: signal?.aborted
				? `web_fetch aborted while resolving host: ${host}`
				: `web_fetch failed to resolve host: ${host}`,
		};
	}
}

export interface PinnedResponse {
	status: number;
	location?: string;
	contentType: string;
	body: string;
	truncated: boolean;
}

export function fetchPinnedHttps(
	url: URL,
	targets: readonly ValidatedTarget[],
	signal: AbortSignal,
	maxBytes: number,
	requestFn: typeof https.request = https.request,
): Promise<PinnedResponse> {
	if (targets.length === 0) {
		return Promise.reject(new Error("web_fetch requires at least one validated target"));
	}
	const primary = targets[0]!;
	return new Promise((resolve, reject) => {
		const hostname = url.hostname.replace(/^\[|\]$/g, "");
		let settled = false;
		const fail = (err: Error) => {
			if (settled) return;
			settled = true;
			reject(err);
		};
		const req = requestFn(
			{
				protocol: "https:",
				hostname,
				port: url.port || 443,
				path: `${url.pathname}${url.search}`,
				method: "GET",
				// Bypass globalAgent so NODE_USE_ENV_PROXY / HTTPS_PROXY cannot circumvent pinned DNS lookup.
				agent: false,
				servername: isIP(hostname) ? undefined : hostname,
				headers: {
					Accept: "text/markdown, text/plain, text/html;q=0.9, application/json;q=0.8",
					"User-Agent": "pi-web-fetch/1.0",
				},
				signal,
				// Pin connections strictly to pre-validated public IPs to prevent DNS rebinding TOCTOU.
				lookup: (_host, opts, cb) => {
					if (typeof opts === "object" && opts !== null && "all" in opts && opts.all) {
						cb(
							null,
							targets.map((t) => ({ address: t.address, family: t.family })),
						);
					} else {
						cb(null, primary.address, primary.family);
					}
				},
			},
			(res) => {
				res.on("error", fail);
				const status = res.statusCode ?? 0;
				const location = typeof res.headers.location === "string" ? res.headers.location : undefined;
				const contentType = typeof res.headers["content-type"] === "string" ? res.headers["content-type"] : "";
				if (status >= 300 && status < 400 && location) {
					if (!settled) {
						settled = true;
						resolve({ status, location, contentType, body: "", truncated: false });
					}
					res.destroy();
					return;
				}
				const chunks: Buffer[] = [];
				let total = 0;
				let truncated = false;
				const finish = () => {
					if (settled) return;
					settled = true;
					resolve({ status, location, contentType, body: Buffer.concat(chunks, total).toString("utf-8"), truncated });
				};
				res.on("data", (chunk: Buffer) => {
					if (settled) return;
					const remaining = maxBytes - total;
					if (chunk.byteLength > remaining) {
						if (remaining > 0) {
							chunks.push(chunk.subarray(0, remaining));
							total += remaining;
						}
						truncated = true;
						finish();
						res.destroy();
						return;
					}
					chunks.push(chunk);
					total += chunk.byteLength;
				});
				res.on("end", finish);
				res.on("close", () => {
					if (settled) return;
					if (res.complete) {
						finish();
					} else {
						fail(new Error("web_fetch connection closed before response completed"));
					}
				});
			},
		);
		req.on("error", fail);
		req.end();
	});
}

export interface WebFetchOptions {
	lookupFn?: typeof lookup;
	requestFn?: typeof https.request;
	timeoutMs?: number;
	maxBytes?: number;
	maxRedirects?: number;
}

export interface WebFetchResult {
	content: Array<{ type: "text"; text: string }>;
	details: Record<string, unknown>;
	isError?: boolean;
}

export async function executeWebFetch(
	rawUrl: string,
	maxChars?: number,
	signal?: AbortSignal,
	options: WebFetchOptions = {},
): Promise<WebFetchResult> {
	let currentUrl: URL;
	try {
		currentUrl = new URL(rawUrl);
	} catch {
		return {
			content: [{ type: "text", text: `Invalid URL: ${rawUrl}` }],
			details: { error: "invalid_url", isError: true },
			isError: true,
		};
	}

	const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
	const maxBytes = options.maxBytes ?? MAX_FETCH_BYTES;
	const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
	let response: PinnedResponse | undefined;
	for (let hop = 0; hop <= maxRedirects; hop++) {
		const validated = await resolvePublicHttpsTarget(currentUrl, options.lookupFn, combinedSignal);
		if (validated.error || !validated.targets || validated.targets.length === 0) {
			const reason = validated.error ?? "web_fetch only allows public https:// URLs.";
			return {
				content: [{ type: "text", text: hop > 0 ? `Blocked redirect: ${reason}` : reason }],
				details: { error: hop > 0 ? "blocked_redirect" : "blocked_url", isError: true },
				isError: true,
			};
		}
		try {
			response = await fetchPinnedHttps(currentUrl, validated.targets, combinedSignal, maxBytes, options.requestFn);
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			return {
				content: [{ type: "text", text: `web_fetch failed: ${msg}` }],
				details: { error: "fetch_failed", isError: true },
				isError: true,
			};
		}
		if (response.status >= 300 && response.status < 400 && response.location) {
			if (hop === maxRedirects) {
				return {
					content: [{ type: "text", text: `web_fetch exceeded ${maxRedirects} redirects.` }],
					details: { error: "too_many_redirects", isError: true },
					isError: true,
				};
			}
			try {
				currentUrl = new URL(response.location, currentUrl);
			} catch {
				return {
					content: [{ type: "text", text: "web_fetch received an invalid redirect URL." }],
					details: { error: "blocked_redirect", isError: true },
					isError: true,
				};
			}
			continue;
		}
		break;
	}
	if (!response) {
		return {
			content: [{ type: "text", text: "web_fetch failed: no response received." }],
			details: { error: "no_response", isError: true },
			isError: true,
		};
	}
	const finalUrl = currentUrl;
	if (response.status < 200 || response.status >= 300) {
		return {
			content: [{ type: "text", text: `web_fetch failed: HTTP ${response.status} for ${finalUrl.toString()}` }],
			details: { status: response.status, isError: true },
			isError: true,
		};
	}

	const raw = response.body;
	const contentType = response.contentType;
	const cleaned = contentType.toLowerCase().includes("html") ? htmlToReadableText(raw) : raw.trim();
	const requestedMax = Number.isFinite(maxChars) ? (maxChars as number) : 16_000;
	const cap = Math.max(1000, Math.min(MAX_FETCH_CHARS, Math.round(requestedMax)));
	const charTruncated = cleaned.length > cap;
	const truncated = response.truncated || charTruncated;
	let body = charTruncated ? cleaned.slice(0, cap) : cleaned;
	if (charTruncated) {
		body += `\n\n[truncated at ${cap} chars]`;
	} else if (response.truncated) {
		body += `\n\n[truncated at ${maxBytes} bytes]`;
	}

	return {
		content: [{ type: "text", text: `URL: ${finalUrl.toString()}\n\n${body}` }],
		details: { url: finalUrl.toString(), chars: body.length, truncated, contentType },
	};
}
