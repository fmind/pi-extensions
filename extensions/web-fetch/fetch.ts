/**
 * SSRF-pinned HTTPS transport with bounded decompression for Pi's `web_fetch` tool.
 */

import type { lookup } from "node:dns/promises";
import * as https from "node:https";
import { isIP } from "node:net";
import * as zlib from "node:zlib";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { sanitizeTerminalText, sliceSafe, toolError } from "../../lib/shared.ts";
import { htmlToReadableText } from "./html.ts";
import { resolvePublicHttpsTarget, type ValidatedTarget } from "./ssrf.ts";

export const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
const MAX_FETCH_BYTES = 512 * 1024;
const MAX_FETCH_CHARS = 24_000;
const MAX_REDIRECTS = 5;

const SUPPORTED_ENCODINGS = new Set(["", "identity", "gzip", "x-gzip", "deflate", "br"]);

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

function createDecompressor(contentEncoding: string): zlib.ZlibTransform | undefined {
	if (contentEncoding === "gzip" || contentEncoding === "x-gzip") return zlib.createGunzip();
	if (contentEncoding === "deflate") return zlib.createInflate();
	if (contentEncoding === "br") return zlib.createBrotliDecompress();
	return undefined;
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
		let wireTruncated = false;
		let activeDecompressor: zlib.ZlibTransform | undefined;
		let activeRes: https.IncomingMessage | undefined;

		const destroyStreams = () => {
			activeDecompressor?.destroy();
			activeRes?.destroy();
		};
		const fail = (err: Error) => {
			if (settled) return;
			settled = true;
			reject(err);
			destroyStreams();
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
					"Accept-Encoding": "gzip, deflate, br",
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
				activeRes = res;
				res.on("error", (err: Error) => {
					if (settled || wireTruncated) return;
					fail(err);
				});
				const status = res.statusCode ?? 0;
				const location = typeof res.headers.location === "string" ? res.headers.location : undefined;
				const contentType = typeof res.headers["content-type"] === "string" ? res.headers["content-type"] : "";
				const rawEncoding = res.headers["content-encoding"];
				const contentEncoding = (
					Array.isArray(rawEncoding) ? rawEncoding.join(", ") : typeof rawEncoding === "string" ? rawEncoding : ""
				)
					.trim()
					.toLowerCase();
				if (status < 200 || status >= 300) {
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
				if (!SUPPORTED_ENCODINGS.has(contentEncoding)) {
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

				const chunks: Buffer[] = [];
				let total = 0;
				let wireTotal = 0;
				let truncated = false;
				const finish = (markTruncated = false) => {
					if (settled) return;
					if (markTruncated) truncated = true;
					settled = true;
					const rawBuf = Buffer.concat(chunks, total);
					const mime = contentType.split(";", 1)[0]?.trim() ?? "";
					if (!mime && rawBuf.includes(0)) {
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
						destroyStreams();
						return;
					}
					const body = (truncated ? trimIncompleteUtf8Tail(rawBuf) : rawBuf).toString("utf-8");
					resolve({ status, location, contentType, contentEncoding: contentEncoding || undefined, body, truncated });
					destroyStreams();
				};

				const appendOutput = (chunk: Buffer) => {
					if (settled || chunk.byteLength === 0) return;
					const remaining = maxBytes - total;
					if (chunk.byteLength > remaining) {
						if (remaining > 0) {
							chunks.push(chunk.subarray(0, remaining));
							total += remaining;
						}
						finish(true);
						return;
					}
					chunks.push(chunk);
					total += chunk.byteLength;
				};

				const decompressor = createDecompressor(contentEncoding);
				activeDecompressor = decompressor;
				if (decompressor) {
					decompressor.on("data", (chunk: Buffer) => appendOutput(chunk));
					decompressor.on("end", () => finish());
					decompressor.on("error", (err: Error) => {
						if (settled) return;
						const errCode = (err as { code?: unknown }).code;
						if (wireTruncated && errCode === "Z_BUF_ERROR") {
							finish(true);
							return;
						}
						fail(err);
					});
				}

				res.on("data", (chunk: Buffer) => {
					if (settled || wireTruncated) return;
					if (!decompressor) {
						appendOutput(chunk);
						return;
					}
					const wireRemaining = maxBytes - wireTotal;
					if (chunk.byteLength > wireRemaining) {
						wireTruncated = true;
						truncated = true;
						if (wireRemaining > 0) {
							wireTotal += wireRemaining;
							decompressor.write(chunk.subarray(0, wireRemaining));
						}
						res.destroy();
						decompressor.end();
						return;
					}
					wireTotal += chunk.byteLength;
					decompressor.write(chunk);
				});
				res.on("end", () => {
					if (settled || wireTruncated) return;
					if (decompressor) decompressor.end();
					else finish();
				});
				res.on("close", () => {
					if (settled || wireTruncated) return;
					if (res.complete) {
						if (decompressor) decompressor.end();
						else finish();
					} else {
						fail(new Error("web_fetch connection closed before response completed"));
					}
				});
			},
		);
		req.on("error", (err: Error) => {
			if (settled || wireTruncated) return;
			fail(err);
		});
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

export interface WebFetchStructuredContent {
	url: string;
	body: string;
	contentType: string;
	chars: number;
	truncated: boolean;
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
	let body = charTruncated ? sliceSafe(cleaned, cap) : cleaned;
	if (charTruncated) {
		body += `\n\n[truncated at ${cap} chars]`;
	} else if (response.truncated) {
		body += `\n\n[truncated at ${maxBytes} bytes]`;
	}

	const structured: WebFetchStructuredContent = {
		url: finalUrl.toString(),
		body,
		contentType,
		chars: body.length,
		truncated,
	};
	return {
		content: [{ type: "text", text: `URL: ${structured.url}\n\n${body}` }],
		details: structured,
		structuredContent: structured,
	};
}
