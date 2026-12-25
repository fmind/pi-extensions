/**
 * Pure SSRF-guarded HTTPS fetch and HTML readability helpers for the Pi web-search extension.
 */

import { lookup } from "node:dns/promises";
import * as https from "node:https";
import { isIP } from "node:net";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { sanitizeTerminalText, toolError } from "../shared.ts";

export const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
const MAX_FETCH_BYTES = 512 * 1024;
const MAX_FETCH_CHARS = 24_000;
const MAX_REDIRECTS = 5;
const HEX_HEXTET_RE = /^[0-9a-f]{1,4}$/;

function isPrivateIPv4(ipv4: string): boolean {
	const parts = ipv4.split(".").map(Number);
	if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
		return true;
	}
	const [a, b, c] = parts as [number, number, number, number];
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
	const hextets: number[] = [];
	for (const g of groups) {
		if (!HEX_HEXTET_RE.test(g)) return null;
		hextets.push(Number.parseInt(g, 16));
	}
	return hextets;
}

export function isPrivateHost(hostname: string): boolean {
	if (hostname.includes("%")) {
		return true;
	}
	const host = hostname
		.toLowerCase()
		.replace(/^\[|\]$/g, "")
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
		const hextets = parseIPv6Hextets(host);
		if (!hextets) return true;
		const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets as [
			number,
			number,
			number,
			number,
			number,
			number,
			number,
			number,
		];
		// Unwrap canonical IPv4-mapped (::ffff:0:0/96) and deprecated IPv4-compatible (::/96) addresses.
		if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && (h5 === 0xffff || h5 === 0)) {
			const ipv4 = `${(h6 >> 8) & 0xff}.${h6 & 0xff}.${(h7 >> 8) & 0xff}.${h7 & 0xff}`;
			return isPrivateIPv4(ipv4);
		}
		// Fail closed outside IANA Global Unicast (2000::/3), then block reserved special-purpose ranges inside it.
		if ((h0 & 0xe000) !== 0x2000) return true;
		return (
			(h0 === 0x2001 && ((h1 & 0xfe00) === 0 || h1 === 0x0db8)) ||
			h0 === 0x2002 ||
			(h0 === 0x3fff && (h1 & 0xf000) === 0)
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

const SKIP_CLOSE_PATTERNS: Readonly<Record<string, RegExp>> = {
	script: /<\/script(?=[\s>])/gi,
	style: /<\/style(?=[\s>])/gi,
	noscript: /<\/noscript(?=[\s>])/gi,
};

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

const ALLOWED_NON_TEXT_TYPES = new Set([
	"application/json",
	"application/xml",
	"application/xhtml+xml",
	"application/javascript",
	"application/ecmascript",
	"application/yaml",
	"application/x-yaml",
	"application/toml",
	"application/x-www-form-urlencoded",
]);

function isSupportedTextContentType(contentType: string): boolean {
	const mime = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
	if (!mime || mime.startsWith("text/")) return true;
	return ALLOWED_NON_TEXT_TYPES.has(mime) || mime.endsWith("+json") || mime.endsWith("+xml");
}

function trimIncompleteUtf8Tail(buf: Buffer): Buffer {
	if (buf.byteLength === 0) return buf;
	let i = buf.byteLength - 1;
	let cont = 0;
	while (i >= 0 && cont < 3 && (buf[i]! & 0xc0) === 0x80) {
		i--;
		cont++;
	}
	if (i < 0) return buf.subarray(0, buf.byteLength - cont);
	const lead = buf[i]!;
	let expected = 1;
	if ((lead & 0xe0) === 0xc0) expected = 2;
	else if ((lead & 0xf0) === 0xe0) expected = 3;
	else if ((lead & 0xf8) === 0xf0) expected = 4;
	else if ((lead & 0x80) !== 0) return buf;
	return buf.byteLength - i < expected ? buf.subarray(0, i) : buf;
}

export function htmlToReadableText(html: string): string {
	const out: string[] = [];
	let i = 0;
	let skipTag: string | null = null;
	while (i < html.length) {
		if (skipTag) {
			const closeRe = SKIP_CLOSE_PATTERNS[skipTag]!;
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
		if (!isClose && Object.hasOwn(SKIP_CLOSE_PATTERNS, tagName)) {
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

export type TargetResolveErrorKind = "blocked" | "dns_failed" | "aborted";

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
): Promise<{ targets?: ValidatedTarget[]; error?: string; errorKind?: TargetResolveErrorKind }> {
	if (url.protocol !== "https:") return { error: "web_fetch only allows public https:// URLs.", errorKind: "blocked" };
	if (url.port && url.port !== "443") {
		return { error: "web_fetch only allows HTTPS port 443.", errorKind: "blocked" };
	}
	if (url.username || url.password) {
		return { error: "web_fetch rejects URLs containing credentials.", errorKind: "blocked" };
	}
	if (isPrivateHost(url.hostname)) {
		return { error: "web_fetch only allows public https:// URLs.", errorKind: "blocked" };
	}
	const host = url.hostname.replace(/^\[|\]$/g, "");
	const directFamily = isIP(host);
	if (directFamily === 4 || directFamily === 6) {
		return { targets: [{ address: host, family: directFamily }] };
	}
	if (signal?.aborted) {
		return { error: `web_fetch aborted while resolving host: ${host}`, errorKind: "aborted" };
	}
	try {
		const resolved = (await raceWithAbort(lookupFn(host, { all: true, verbatim: true }), signal)) as Array<{
			address: string;
			family: number;
		}>;
		if (resolved.length === 0) {
			return { error: `web_fetch failed to resolve host: ${host}`, errorKind: "dns_failed" };
		}
		const targets: ValidatedTarget[] = [];
		for (const entry of resolved) {
			const addrFamily = isIP(entry.address);
			if (addrFamily === 0 || isPrivateHost(entry.address)) {
				return {
					error: "web_fetch blocked host resolving to a private or reserved IP address.",
					errorKind: "blocked",
				};
			}
			targets.push({ address: entry.address, family: addrFamily });
		}
		return { targets };
	} catch {
		return signal?.aborted
			? { error: `web_fetch aborted while resolving host: ${host}`, errorKind: "aborted" }
			: { error: `web_fetch failed to resolve host: ${host}`, errorKind: "dns_failed" };
	}
}

export interface PinnedResponse {
	status: number;
	location?: string;
	contentType: string;
	contentEncoding?: string;
	body: string;
	truncated: boolean;
	rejectedError?: { code: "unsupported_encoding" | "unsupported_content_type"; message: string };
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
					"Accept-Encoding": "identity",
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
				const rawEncoding = res.headers["content-encoding"];
				const contentEncoding = (
					Array.isArray(rawEncoding) ? rawEncoding.join(", ") : typeof rawEncoding === "string" ? rawEncoding : ""
				)
					.trim()
					.toLowerCase();
				if (status >= 300 && status < 400 && location) {
					if (!settled) {
						settled = true;
						resolve({
							status,
							location,
							contentType,
							contentEncoding: contentEncoding || undefined,
							body: "",
							truncated: false,
						});
					}
					res.destroy();
					return;
				}
				if (status >= 200 && status < 300) {
					if (contentEncoding && contentEncoding !== "identity") {
						if (!settled) {
							settled = true;
							resolve({
								status,
								contentType,
								contentEncoding,
								body: "",
								truncated: false,
								rejectedError: {
									code: "unsupported_encoding",
									message: `web_fetch does not support Content-Encoding: ${sanitizeTerminalText(contentEncoding, true)}`,
								},
							});
						}
						res.destroy();
						return;
					}
					if (!isSupportedTextContentType(contentType)) {
						const mime = contentType.split(";", 1)[0]?.trim() || contentType;
						if (!settled) {
							settled = true;
							resolve({
								status,
								contentType,
								contentEncoding: contentEncoding || undefined,
								body: "",
								truncated: false,
								rejectedError: {
									code: "unsupported_content_type",
									message: `web_fetch does not support Content-Type: ${sanitizeTerminalText(mime, true)}`,
								},
							});
						}
						res.destroy();
						return;
					}
				}
				const chunks: Buffer[] = [];
				let total = 0;
				let truncated = false;
				const finish = () => {
					if (settled) return;
					settled = true;
					const rawBuf = Buffer.concat(chunks, total);
					const mime = contentType.split(";", 1)[0]?.trim() ?? "";
					if (status >= 200 && status < 300 && !mime && rawBuf.includes(0)) {
						resolve({
							status,
							location,
							contentType,
							contentEncoding: contentEncoding || undefined,
							body: "",
							truncated: false,
							rejectedError: {
								code: "unsupported_content_type",
								message: "web_fetch rejected binary response without text Content-Type.",
							},
						});
						return;
					}
					const body = (truncated ? trimIncompleteUtf8Tail(rawBuf) : rawBuf).toString("utf-8");
					resolve({ status, location, contentType, contentEncoding: contentEncoding || undefined, body, truncated });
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

export interface WebFetchDetails {
	url?: string;
	chars?: number;
	truncated?: boolean;
	contentType?: string;
	contentEncoding?: string;
	error?: string;
	status?: number;
}

export async function executeWebFetch(
	rawUrl: string,
	maxChars?: number,
	signal?: AbortSignal,
	options: WebFetchOptions = {},
): Promise<AgentToolResult<WebFetchDetails>> {
	let currentUrl: URL;
	try {
		currentUrl = new URL(rawUrl);
	} catch {
		return toolError<WebFetchDetails>(`Invalid URL: ${sanitizeTerminalText(rawUrl, true)}`, { error: "invalid_url" });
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
			if (validated.errorKind === "blocked") {
				return toolError<WebFetchDetails>(hop > 0 ? `Blocked redirect: ${reason}` : reason, {
					error: hop > 0 ? "blocked_redirect" : "blocked_url",
				});
			}
			return toolError<WebFetchDetails>(reason, { error: validated.errorKind ?? "dns_failed" });
		}
		try {
			response = await fetchPinnedHttps(currentUrl, validated.targets, combinedSignal, maxBytes, options.requestFn);
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			return toolError<WebFetchDetails>(`web_fetch failed: ${sanitizeTerminalText(msg, true)}`, {
				error: "fetch_failed",
			});
		}
		if (response.status >= 300 && response.status < 400 && response.location) {
			if (hop === maxRedirects) {
				return toolError<WebFetchDetails>(`web_fetch exceeded ${maxRedirects} redirects.`, {
					error: "too_many_redirects",
				});
			}
			try {
				currentUrl = new URL(response.location, currentUrl);
			} catch {
				return toolError<WebFetchDetails>("web_fetch received an invalid redirect URL.", {
					error: "blocked_redirect",
				});
			}
			continue;
		}
		break;
	}
	if (!response) {
		return toolError<WebFetchDetails>("web_fetch failed: no response received.", { error: "no_response" });
	}
	const finalUrl = currentUrl;
	if (response.status < 200 || response.status >= 300) {
		return toolError<WebFetchDetails>(`web_fetch failed: HTTP ${response.status} for ${finalUrl.toString()}`, {
			status: response.status,
		});
	}
	if (response.rejectedError) {
		return toolError<WebFetchDetails>(response.rejectedError.message, {
			error: response.rejectedError.code,
			contentType: response.contentType,
			...(response.contentEncoding ? { contentEncoding: response.contentEncoding } : {}),
		});
	}

	const raw = response.body;
	const contentType = response.contentType;
	const readable = contentType.toLowerCase().includes("html") ? htmlToReadableText(raw) : raw.trim();
	const cleaned = sanitizeTerminalText(readable);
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
