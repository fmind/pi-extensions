import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type * as https from "node:https";
import { describe, it } from "node:test";
import * as zlib from "node:zlib";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { executeWebFetch, fetchPinnedHttps, type WebFetchOptions } from "../extensions/web-fetch/fetch.ts";
import { htmlToReadableText } from "../extensions/web-fetch/html.ts";
import webFetchExtension from "../extensions/web-fetch/index.ts";
import { isPrivateHost, resolvePublicHttpsTarget } from "../extensions/web-fetch/ssrf.ts";
import { makeCtx, THEME } from "./helpers.ts";

function setupWebFetch(options: WebFetchOptions = {}) {
	const tools = new Map<string, ToolDefinition>();
	const hooks: string[] = [];
	const pi = {
		on(event: string) {
			hooks.push(event);
			return () => {};
		},
		registerTool(tool: ToolDefinition) {
			tools.set(tool.name, tool);
		},
	} as unknown as ExtensionAPI;
	webFetchExtension(pi, options);
	return { hooks, webFetch: tools.get("web_fetch")! };
}

function makeMockRequest(
	handler: (opts: https.RequestOptions) => {
		status: number;
		headers?: Record<string, string | string[] | undefined>;
		body?: string | Buffer;
	},
): typeof https.request {
	return ((opts: https.RequestOptions, onRes?: (res: https.IncomingMessage) => void) => {
		const req = new EventEmitter() as any;
		req.end = () => {
			const reply = handler(opts);
			const res = new EventEmitter() as any;
			res.statusCode = reply.status;
			res.headers = reply.headers ?? {};
			res.complete = true;
			res.resume = () => res;
			res.destroy = () => res;
			onRes?.(res);
			if (reply.body !== undefined) {
				res.emit("data", typeof reply.body === "string" ? Buffer.from(reply.body) : reply.body);
			}
			res.emit("end");
		};
		return req;
	}) as unknown as typeof https.request;
}

describe("web-fetch SSRF, HTML, encoding, and pinning", () => {
	it("blocks private/reserved hosts and allows public hosts (direct and URL-normalized)", () => {
		const blockedHosts = [
			"localhost",
			"LOCALHOST.",
			"sub.localhost.",
			"printer.local",
			"metadata.google.internal",
			"0.0.0.0",
			"127.0.0.1",
			"10.0.0.1",
			"172.16.0.1",
			"192.168.1.1",
			"100.64.0.1",
			"100.127.255.254",
			"169.254.169.254",
			"192.0.0.1",
			"192.0.2.1",
			"192.88.99.1",
			"198.18.0.1",
			"198.51.100.1",
			"203.0.113.1",
			"224.0.0.1",
			"240.0.0.1",
			"255.255.255.255",
			"metadata",
			"[64:ff9b::1.1.1.1]",
			"[2001:db8::1]",
			"[2001:1ff::1]",
			"[2002:c000:0204::1]",
			"[3fff::1]",
			"[3fff:fff::1]",
			"[5f00::1]",
			"[fe00::1]",
			"[4000::1]",
			"[100::1]",
			"[fec0::1]",
			"[ff02::1]",
			"fe80::1%eth0.10",
			"2606:4700::1%eth0",
			"[::]",
			"[::1]",
			"[FE80::1]",
			"[FD00:EC2::254]",
			"[::ffff:127.0.0.1]",
			"[::FFFF:169.254.169.254]",
			"::ffff:0:10.0.0.1",
			"::ffff:0:1.1.1.1",
			"0::ffff:127.0.0.1",
			"0:0:0:0:0:ffff:7f00:1",
			"0000:0000:0000:0000:0000:ffff:a9fe:a9fe",
			"[::ffff:7f00:1]",
			"[::127.0.0.1]",
			"[::7f00:1]",
			"[::a9fe:a9fe]",
			"0:0:0:0:0:0:7f00:1",
			"0000:0000:0000:0000:0000:0000:7f00:0001",
		];
		const allowedHosts = [
			"1.1.1.1",
			"100.128.0.1",
			"172.32.0.1",
			"example.com",
			"[::ffff:1.1.1.1]",
			"0::ffff:1.1.1.1",
			"[::1.1.1.1]",
			"[::101:101]",
			"[2001:200::1]",
			"[3fff:1000::1]",
			"2606:4700:4700::1111",
		];
		for (const host of blockedHosts) {
			assert.equal(isPrivateHost(host), true, `expected blocked: ${host}`);
			if (!host.includes("%")) {
				const bracketed = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
				assert.equal(isPrivateHost(new URL(`https://${bracketed}/`).hostname), true, `expected URL blocked: ${host}`);
			}
		}
		for (const host of allowedHosts) {
			assert.equal(isPrivateHost(host), false, `expected allowed: ${host}`);
			const bracketed = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
			assert.equal(isPrivateHost(new URL(`https://${bracketed}/`).hostname), false, `expected URL allowed: ${host}`);
		}
	});

	it("strips repeated script/style/noscript/svg/template blocks, handles quoted tags, and decodes entities once", () => {
		const sample = [
			"<h1>Title</h1>",
			"<!-- <script>never closed comment -->",
			'<div title="a > b">Quoted</div>',
			"<svg><text>hidden svg</text></svg><svg /><p>Visible</p>",
			'<svg class="icon" viewBox="0 0 24 24"/><p>AfterAttrSvg</p>',
			"<svg width='16' height='16'/><svg disabled/><p>AfterBoolSvg</p>",
			'<svg><svg class="icon"/></svg><p>AfterNestedSvg</p>',
			"<svg data-url=https://example.com/><desc>url-slash hidden</desc></svg>",
			'<svg width="0" height="0" / ><desc>ws-slash hidden</desc></svg>',
			"<svg a= /><desc>eq-slash hidden</desc></svg>",
			"<svg><svg><path/></svg><text>nested svg hidden</text></svg>",
			"<template><template><p>inner</p></template><p>outer hidden</p></template>",
			"<template><!-- </template> --><p>comment-bypass hidden</p></template>",
			"<template><script></template></script>raw-in-template hidden</template>",
			"<template></ template>ws-close hidden</template>",
			"<svg></ svg>svg-ws-close hidden</svg>",
			'<div a="" "><template><p class="a">quote-desync hidden</p></template>',
			'<!a="><template><p class="a">bogus-bang hidden</p></template>',
			"<!--><template><!-- --><p>empty-comment hidden</p></template>",
			"<script><!--<script></script>-->double-esc hidden</script>",
			"<script><!--<script\f>var s='</script>formfeed hidden';--></script>",
			"<svg><![CDATA[ > </svg>cdata hidden ]]></svg>",
			"<iframe><p>iframe hidden</p><script>iframe script</script></iframe>",
			"<noembed>noembed hidden</noembed>",
			"<noframes>noframes hidden</noframes>",
			'<script></script a=">end-quote hidden"></script>',
			"<template/><p>non-void hidden</p></template>",
			"<noscript/><p>noscript hidden</p></noscript>",
			"<script src=https://cdn.example/>attr-slash hidden</script>",
			"<a href=/wiki/O'Brien>OBrien</a><p>if x < 5, it's ok</p>",
			"<script type='text/javascript'>for (let i = 0; i < 10; i++) { const x = '<div>'; }</script >",
			"<style>.x > .y {}</style>",
			"<noscript><p>hidden</p></noscript>",
			"<p>A &amp;lt; B &amp;#39; &apos;ok&apos; &#39;x&#39; &#x27;y&#x27; &mdash; &#xD800;&#x00;&#9999999;&quot;z&quot;</p>",
			"<script>x()</script><p>After</p><script>y()</script>",
		].join("");
		assert.equal(
			htmlToReadableText(sample),
			"Title\nQuoted\nVisible\nAfterAttrSvg\nAfterBoolSvg\nAfterNestedSvg\nOBrien if x < 5, it's ok\nA &lt; B &#39; 'ok' 'x' 'y' — \"z\"\nAfter",
		);

		for (const cloaked of [
			"<script><!--><script></script><style></script>short-esc hidden</style>",
			"<style></style\u00a0>nbsp-style hidden</style>",
			"<iframe></iframe\u00a0>nbsp-iframe hidden</iframe>",
			"<template></template\u00a0>nbsp-template hidden</template>",
			'<div a=x="><style>">unquoted-eq hidden</style></div>',
			'<div ="><style>">leading-eq hidden</style></div>',
			'<style></style a=x="><style>">close-unquoted-eq hidden</style>',
			"<template><svg><![CDATA[></template>]]>tmpl-svg-cdata hidden</svg></template>",
			"<template><math><mi><![CDATA[></template>]]>tmpl-math-cdata hidden</mi></math></template>",
			"<svg><p><style></svg>svg-breakout hidden</style>",
			"<svg><desc><style></svg>svg-desc-style hidden</style></desc></svg>",
			"<svg><foreignObject><div><![CDATA[></div></foreignObject></svg><style>]]></svg>svg-fo-html-cdata hidden</style>",
			"<svg><desc><div></svg>desc-div-svg hidden</div></desc></svg>",
			"<svg></p><style></svg>svg-end-p hidden</style>",
			"<svg></br><style></svg>svg-end-br hidden</style>",
			"<svg><desc></p><![CDATA[><style>]]></svg>desc-end-p hidden</style>",
			"<svg><font color=x><style></svg>svg-font-color hidden</style>",
			"<svg><mi><style></svg><script></style></svg>svg-mi hidden</script>",
			"<svg><desc><math><annotation-xml><style></svg><script></style></svg>math-annot-plain hidden</script>",
			'<template><math><annotation-xml encoding="text/html"><style></template>math-annot-html hidden</style></annotation-xml></math></template>',
			"<template><math><mi><mglyph/><![CDATA[></template>]]>math-mglyph hidden</mi></math></template>",
			"<svg><bloc\u212aquote>kelvin-breakout hidden</svg>",
			"<title><!--</title><style>-->title-comment hidden</style>",
			'<title><a b="</title><style>">title-attr hidden</style>',
			"<xmp><!--</xmp><style>-->xmp-comment hidden</style>",
		]) {
			assert.equal(htmlToReadableText(cloaked), "", `expected empty readable text for: ${cloaked}`);
		}
		assert.equal(
			htmlToReadableText("<textarea>a &lt; b <!--</textarea><style>-->textarea-comment hidden</style>"),
			"a < b <!--",
		);
		const manyScripts = `${"<script>var a=1;</script>".repeat(500)}<p>keep</p>`;
		assert.equal(htmlToReadableText(manyScripts), "keep");
		assert.equal(htmlToReadableText(`<script>${"</script ".repeat(1_000)}`), "");
		assert.equal(htmlToReadableText(`${" ".repeat(10_000)}x${" ".repeat(10_000)}\n`), "x");

		// Linear-time guard against nested-open + unmatched-close stack DoS inside 512 KiB budget
		const dosStart = performance.now();
		assert.equal(
			htmlToReadableText(`<template>${"<a>".repeat(80_000)}${"</b>".repeat(60_000)}</template>keep`),
			"keep",
		);
		assert.equal(htmlToReadableText(`${"<svg>".repeat(50_000)}${"</x>".repeat(60_000)}`), "");
		assert.ok(performance.now() - dosStart < 2_000, "deeply nested unmatched close tags must stay linear-time");
	});

	it("classifies blocked, dns_failed, and aborted target resolution separately and sends Accept-Encoding: gzip, deflate, br", async () => {
		const dualLookup = async () => [
			{ address: "2606:4700:4700::1111", family: 6 },
			{ address: "1.1.1.1", family: 4 },
		];
		const ok = await resolvePublicHttpsTarget(new URL("https://example.com/"), dualLookup);
		assert.equal(ok.error, undefined);
		assert.deepEqual(ok.targets, [
			{ address: "2606:4700:4700::1111", family: 6 },
			{ address: "1.1.1.1", family: 4 },
		]);

		const port8443 = await resolvePublicHttpsTarget(new URL("https://1.1.1.1:8443/"), dualLookup);
		assert.equal(port8443.errorKind, "blocked");
		assert.equal((await resolvePublicHttpsTarget(new URL("https://1.1.1.1:443/"), dualLookup)).error, undefined);
		const credsUrl = new URL("https://1.1.1.1/");
		credsUrl.username = "u";
		credsUrl.password = "p";
		assert.equal((await resolvePublicHttpsTarget(credsUrl, dualLookup)).errorKind, "blocked");

		const mixed = await resolvePublicHttpsTarget(new URL("https://example.com/"), async () => [
			{ address: "1.1.1.1", family: 4 },
			{ address: "127.0.0.1", family: 4 },
		]);
		assert.equal(mixed.errorKind, "blocked");

		const emptyDns = await resolvePublicHttpsTarget(new URL("https://example.com/"), async () => []);
		assert.equal(emptyDns.errorKind, "dns_failed");

		const abortCtrl = new AbortController();
		const aborted = await resolvePublicHttpsTarget(
			new URL("https://example.com/"),
			() => {
				setTimeout(() => abortCtrl.abort(), 10);
				return new Promise(() => {});
			},
			abortCtrl.signal,
		);
		assert.equal(aborted.errorKind, "aborted");

		let capturedAll: unknown;
		let capturedAgent: unknown;
		let capturedAcceptEncoding: unknown;
		const captureReq = makeMockRequest((opts) => {
			capturedAgent = opts.agent;
			capturedAcceptEncoding = opts.headers?.["Accept-Encoding"];
			opts.lookup?.("example.com", { all: true }, (_err, addrs) => {
				capturedAll = addrs;
			});
			return { status: 200, headers: { "content-type": "text/plain" }, body: "ok" };
		});
		const fetched = await fetchPinnedHttps(
			new URL("https://example.com/"),
			ok.targets!,
			new AbortController().signal,
			1024,
			captureReq,
		);
		assert.equal(fetched.body, "ok");
		assert.equal(capturedAgent, false);
		assert.equal(capturedAcceptEncoding, "gzip, deflate, br");
		assert.deepEqual(capturedAll, ok.targets);
	});

	it("follows validated redirects, decompresses gzip/deflate/br, caps bombs, and rejects unsupported encodings or binary bodies", async () => {
		const publicLookup = async (host: string) => {
			if (host === "evil-rebind.example") return [{ address: "127.0.0.1", family: 4 }];
			if (host === "missing.example") throw new Error("ENOTFOUND");
			return [{ address: "93.184.216.34", family: 4 }];
		};

		// Multi-hop relative redirect + HTML readability + terminal sanitization + maxChars floor
		const ok = await executeWebFetch("https://docs.example/start", 500, undefined, {
			lookupFn: publicLookup as any,
			requestFn: makeMockRequest((opts) => {
				if (opts.path === "/start") return { status: 302, headers: { location: "/final?page=1" } };
				return {
					status: 200,
					headers: { "content-type": "Text/HTML; charset=UTF-8" },
					body: `<script>alert(1)</script><h1>Guide\x1b]8;;https://evil.test\x07\u202e</h1><p>${"a".repeat(1200)}</p>`,
				};
			}),
		});
		assert.equal(ok.isError, undefined);
		assert.equal(ok.details?.url, "https://docs.example/final?page=1");
		assert.equal(ok.details?.truncated, true);
		assert.deepEqual(ok.structuredContent, ok.details);
		assert.doesNotMatch(ok.content[0]?.text ?? "", /alert\(1\)|\x1b|\u202e/);
		assert.match(ok.content[0]?.text ?? "", /\[truncated at 1000 chars\]/);

		// UTF-16 surrogate pair at maxChars boundary is not split
		const surrogate = await executeWebFetch("https://docs.example/emoji-chars", 1000, undefined, {
			lookupFn: publicLookup as any,
			requestFn: makeMockRequest(() => ({
				status: 200,
				headers: { "content-type": "text/plain" },
				body: `${"a".repeat(999)}🚀`,
			})),
		});
		assert.equal(surrogate.isError, undefined);
		const surrogateBody = (surrogate.structuredContent as any).body.split("\n\n[truncated at 1000 chars]")[0];
		assert.equal(surrogateBody.length, 999);
		assert.equal(surrogateBody.charCodeAt(surrogateBody.length - 1) >= 0xd800, false);

		// Allowed structured content types pass
		for (const ct of ["application/json", "application/atom+xml; charset=utf-8", "application/yaml"]) {
			const res = await executeWebFetch("https://docs.example/data", undefined, undefined, {
				lookupFn: publicLookup as any,
				requestFn: makeMockRequest(() => ({ status: 200, headers: { "content-type": ct }, body: "ok" })),
			});
			assert.equal(res.isError, undefined, `expected allowed content-type: ${ct}`);
		}

		// Supported compressed encodings (gzip, deflate, br) decompress cleanly
		const compressedCases: Array<[string, Buffer]> = [
			["gzip", zlib.gzipSync("hello gzip")],
			["deflate", zlib.deflateSync("hello deflate")],
			["br", zlib.brotliCompressSync("hello br")],
		];
		for (const [enc, payload] of compressedCases) {
			const res = await executeWebFetch(`https://docs.example/${enc}`, undefined, undefined, {
				lookupFn: publicLookup as any,
				requestFn: makeMockRequest(() => ({
					status: 200,
					headers: { "content-type": "text/plain", "content-encoding": enc },
					body: payload,
				})),
			});
			assert.equal(res.isError, undefined, `expected ${enc} to succeed`);
			assert.equal((res.structuredContent as any).body, `hello ${enc}`);
		}

		// Zip-bomb decompressed cap and compressed wire-size cap truncate safely
		const bomb = await executeWebFetch("https://docs.example/bomb", undefined, undefined, {
			lookupFn: publicLookup as any,
			maxBytes: 100,
			requestFn: makeMockRequest(() => ({
				status: 200,
				headers: { "content-type": "text/plain", "content-encoding": "gzip" },
				body: zlib.gzipSync("A".repeat(10_000)),
			})),
		});
		assert.equal(bomb.isError, undefined);
		assert.equal(bomb.details?.truncated, true);
		assert.match(bomb.content[0]?.text ?? "", /\[truncated at 100 bytes\]/);

		const bigText = Buffer.from(Array.from({ length: 4000 }, (_, i) => `${i}:line\n`).join(""));
		const bigWireCases: Array<[string, Buffer]> = [
			["gzip", zlib.gzipSync(bigText)],
			["deflate", zlib.deflateSync(bigText)],
			["br", zlib.brotliCompressSync(bigText)],
		];
		for (const [enc, payload] of bigWireCases) {
			assert.ok(payload.byteLength > 64, `expected ${enc} payload > 64B`);
			const bigWire = await executeWebFetch(`https://docs.example/bigwire-${enc}`, undefined, undefined, {
				lookupFn: publicLookup as any,
				maxBytes: 64,
				requestFn: makeMockRequest(() => ({
					status: 200,
					headers: { "content-type": "text/plain", "content-encoding": enc },
					body: payload,
				})),
			});
			assert.equal(bigWire.isError, undefined, `expected wire-truncated ${enc} to succeed`);
			assert.equal(bigWire.details?.truncated, true);
			if (enc !== "br") {
				assert.match((bigWire.structuredContent as any).body, /^0:line/);
			}
		}

		// Corrupt compressed streams fail closed both below and above maxBytes
		for (const enc of ["gzip", "deflate", "br"]) {
			for (const size of [32, 256]) {
				const corrupt = await executeWebFetch(`https://docs.example/corrupt-${enc}-${size}`, undefined, undefined, {
					lookupFn: publicLookup as any,
					maxBytes: 64,
					requestFn: makeMockRequest(() => ({
						status: 200,
						headers: { "content-type": "text/plain", "content-encoding": enc },
						body: Buffer.from("A".repeat(size)),
					})),
				});
				assert.equal(corrupt.isError, true, `expected corrupt ${enc} (${size}B) to fail`);
				assert.equal(corrupt.details?.error, "fetch_failed");
			}
		}

		// Stacked and unknown Content-Encodings fail closed
		for (const enc of ["gzip, br", "zstd"]) {
			const unsupported = await executeWebFetch("https://docs.example/enc", undefined, undefined, {
				lookupFn: publicLookup as any,
				requestFn: makeMockRequest(() => ({
					status: 200,
					headers: { "content-type": "text/plain", "content-encoding": enc },
					body: Buffer.from([0x1f, 0x8b, 0x08]),
				})),
			});
			assert.equal(unsupported.isError, true, `expected ${enc} to be rejected`);
			assert.equal(unsupported.details?.error, "unsupported_encoding");
		}

		// Binary content types rejected
		for (const ct of ["application/pdf", "image/png"]) {
			const bin = await executeWebFetch("https://docs.example/bin", undefined, undefined, {
				lookupFn: publicLookup as any,
				requestFn: makeMockRequest(() => ({ status: 200, headers: { "content-type": ct }, body: "%PDF-1.7" })),
			});
			assert.equal(bin.isError, true);
			assert.equal(bin.details?.error, "unsupported_content_type");
		}

		// Untyped binary payload containing NUL byte rejected
		const nulBin = await executeWebFetch("https://docs.example/raw", undefined, undefined, {
			lookupFn: publicLookup as any,
			requestFn: makeMockRequest(() => ({ status: 200, headers: {}, body: Buffer.from([0x61, 0x00, 0x62]) })),
		});
		assert.equal(nulBin.isError, true);
		assert.equal(nulBin.details?.error, "unsupported_content_type");

		// Redirect to private host -> blocked_redirect
		const ssrfRedirect = await executeWebFetch("https://docs.example/start", undefined, undefined, {
			lookupFn: publicLookup as any,
			requestFn: makeMockRequest(() => ({
				status: 302,
				headers: { location: "https://evil-rebind.example/secret" },
			})),
		});
		assert.equal(ssrfRedirect.isError, true);
		assert.equal(ssrfRedirect.details?.error, "blocked_redirect");
		assert.match(ssrfRedirect.content[0]?.text ?? "", /Blocked redirect/);

		// Redirect DNS failure -> dns_failed (not blocked_redirect)
		const dnsRedirect = await executeWebFetch("https://docs.example/start", undefined, undefined, {
			lookupFn: publicLookup as any,
			requestFn: makeMockRequest(() => ({
				status: 302,
				headers: { location: "https://missing.example/page" },
			})),
		});
		assert.equal(dnsRedirect.isError, true);
		assert.equal(dnsRedirect.details?.error, "dns_failed");
		assert.doesNotMatch(dnsRedirect.content[0]?.text ?? "", /Blocked redirect/);

		// Redirect HTTP downgrade -> blocked_redirect
		const httpDowngrade = await executeWebFetch("https://docs.example/start", undefined, undefined, {
			lookupFn: publicLookup as any,
			requestFn: makeMockRequest(() => ({
				status: 301,
				headers: { location: "http://docs.example/insecure" },
			})),
		});
		assert.equal(httpDowngrade.isError, true);
		assert.equal(httpDowngrade.details?.error, "blocked_redirect");

		// Redirect hop cap
		const tooMany = await executeWebFetch("https://docs.example/loop", undefined, undefined, {
			lookupFn: publicLookup as any,
			maxRedirects: 2,
			requestFn: makeMockRequest(() => ({ status: 302, headers: { location: "/loop" } })),
		});
		assert.equal(tooMany.isError, true);
		assert.equal(tooMany.details?.error, "too_many_redirects");

		// Non-2xx status
		const notFound = await executeWebFetch("https://docs.example/missing", undefined, undefined, {
			lookupFn: publicLookup as any,
			requestFn: makeMockRequest(() => ({ status: 404, headers: { "content-type": "text/plain" }, body: "nope" })),
		});
		assert.equal(notFound.isError, true);
		assert.equal(notFound.details?.status, 404);

		// Byte-only truncation splits mid-UTF-8 emoji without emitting U+FFFD and preserves leading emoji
		const byteTrunc = await executeWebFetch("https://docs.example/emoji", 16_000, undefined, {
			lookupFn: publicLookup as any,
			maxBytes: 6,
			requestFn: makeMockRequest(() => ({
				status: 200,
				headers: { "content-type": "text/plain" },
				body: "🚀🚀🚀",
			})),
		});
		assert.equal(byteTrunc.isError, undefined);
		assert.equal(byteTrunc.details?.truncated, true);
		assert.match(byteTrunc.content[0]?.text ?? "", /\n\n🚀\n\n\[truncated at 6 bytes\]/);
		assert.doesNotMatch(byteTrunc.content[0]?.text ?? "", /\uFFFD/);
	});

	it("destroys 3xx redirect streams safely, rejects incomplete close, and flags byte truncation", async () => {
		let redirectDestroyed = false;
		const redirectRequest = ((_opts: https.RequestOptions, onRes?: (res: https.IncomingMessage) => void) => {
			const req = new EventEmitter() as any;
			req.end = () => {
				const res = new EventEmitter() as any;
				res.statusCode = 302;
				res.headers = { location: "https://example.com/next" };
				res.complete = false;
				res.resume = () => {
					throw new Error("should destroy redirect response instead of draining");
				};
				res.destroy = () => {
					redirectDestroyed = true;
					res.emit("error", new Error("reset during redirect"));
					return res;
				};
				onRes?.(res);
			};
			return req;
		}) as unknown as typeof https.request;

		const redir = await fetchPinnedHttps(
			new URL("https://1.1.1.1/"),
			[{ address: "1.1.1.1", family: 4 }],
			new AbortController().signal,
			1024,
			redirectRequest,
		);
		assert.equal(redir.status, 302);
		assert.equal(redirectDestroyed, true);

		const incompleteRequest = ((_opts: https.RequestOptions, onRes?: (res: https.IncomingMessage) => void) => {
			const req = new EventEmitter() as any;
			req.end = () => {
				const res = new EventEmitter() as any;
				res.statusCode = 200;
				res.headers = { "content-type": "text/plain" };
				res.complete = false;
				res.resume = () => res;
				res.destroy = () => res;
				onRes?.(res);
				res.emit("data", Buffer.from("partial"));
				res.emit("close");
			};
			return req;
		}) as unknown as typeof https.request;

		await assert.rejects(
			fetchPinnedHttps(
				new URL("https://1.1.1.1/"),
				[{ address: "1.1.1.1", family: 4 }],
				new AbortController().signal,
				1024,
				incompleteRequest,
			),
			/closed before response completed/,
		);

		const truncatingRequest = ((_opts: https.RequestOptions, onRes?: (res: https.IncomingMessage) => void) => {
			const req = new EventEmitter() as any;
			req.end = () => {
				const res = new EventEmitter() as any;
				res.statusCode = 200;
				res.headers = { "content-type": "text/plain" };
				res.complete = false;
				res.resume = () => res;
				res.destroy = () => {
					req.emit("error", new Error("ECONNRESET on destroy"));
					res.emit("close");
					return res;
				};
				onRes?.(res);
				res.emit("data", Buffer.from("0123456789abcdef"));
			};
			return req;
		}) as unknown as typeof https.request;

		const truncated = await fetchPinnedHttps(
			new URL("https://1.1.1.1/"),
			[{ address: "1.1.1.1", family: 4 }],
			new AbortController().signal,
			6,
			truncatingRequest,
		);
		assert.equal(truncated.body, "012345");
		assert.equal(truncated.truncated, true);

		// HTTP 503 with mid-body close preserves status 503 instead of failing as fetch_failed
		const errorCloseRequest = ((_opts: https.RequestOptions, onRes?: (res: https.IncomingMessage) => void) => {
			const req = new EventEmitter() as any;
			req.end = () => {
				const res = new EventEmitter() as any;
				res.statusCode = 503;
				res.headers = { "content-type": "text/html" };
				res.complete = false;
				res.destroy = () => {
					res.emit("close");
					return res;
				};
				onRes?.(res);
			};
			return req;
		}) as unknown as typeof https.request;

		const unavailable = await executeWebFetch("https://1.1.1.1/down", undefined, undefined, {
			requestFn: errorCloseRequest,
		});
		assert.equal(unavailable.isError, true);
		assert.equal(unavailable.details?.status, 503);

		// Mid-transfer AbortSignal settles to fetch_failed error
		const midAbort = new AbortController();
		const abortRequest = ((opts: https.RequestOptions) => {
			const req = new EventEmitter() as any;
			req.end = () => {
				opts.signal?.addEventListener("abort", () => req.emit("error", new Error("aborted")), { once: true });
				setTimeout(() => midAbort.abort(), 10);
			};
			return req;
		}) as unknown as typeof https.request;
		const midAbortRes = await executeWebFetch("https://1.1.1.1/slow", undefined, midAbort.signal, {
			requestFn: abortRequest,
		});
		assert.equal(midAbortRes.isError, true);
		assert.equal(midAbortRes.details?.error, "fetch_failed");
	});

	it("registers read-only open-world annotations, executes via tool wrapper, and renders call/result states safely", async () => {
		const { hooks, webFetch } = setupWebFetch();
		assert.deepEqual(hooks, []);
		assert.deepEqual(webFetch.annotations, {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: true,
		});
		assert.equal(
			(await webFetch.execute("1", { url: "not-a-url" }, undefined, undefined, makeCtx("/tmp"))).isError,
			true,
		);

		const firstCall = webFetch.renderCall!(undefined, THEME);
		assert.match(firstCall.text, /\.\.\./);
		const reusedCall = webFetch.renderCall!({ url: "https://example.com\x1b[31m/docs" }, THEME, {
			keyHint: (_id, desc) => desc,
			lastComponent: firstCall,
		});
		assert.equal(reusedCall, firstCall);
		assert.match(reusedCall.text, /https:\/\/example\.com\/docs/);
		assert.doesNotMatch(reusedCall.text, /\x1b/);

		assert.match(
			webFetch.renderResult!(
				{ content: [{ type: "text", text: "" }], details: {} },
				{ expanded: false, isPartial: true },
				THEME,
			).text,
			/fetching\.\.\./,
		);
		assert.doesNotMatch(
			webFetch.renderResult!(
				{ content: [{ type: "text", text: "\x1b[31mhi\x1b[0m" }], details: { chars: 2 } },
				{ expanded: true },
				THEME,
			).text,
			/\x1b/,
		);
		const keyCtx = { keyHint: (_id: string, desc: string) => `alt+o ${desc}` };
		const collapsedOk = webFetch.renderResult!(
			{ content: [{ type: "text", text: "body" }], details: { chars: 4, truncated: true } },
			{ expanded: false },
			THEME,
			keyCtx,
		);
		assert.match(collapsedOk.text, /4 chars \(truncated\) \(alt\+o to expand\)/);
		const collapsedErr = webFetch.renderResult!(
			{
				content: [{ type: "text", text: "web_fetch failed: HTTP 404\x1b[31m\nsecond line" }],
				details: { error: "http_error" },
				isError: true,
			},
			{ expanded: false },
			THEME,
			keyCtx,
		);
		assert.match(collapsedErr.text, /fetch failed/);
		assert.match(collapsedErr.text, /web_fetch failed: HTTP 404/);
		assert.match(collapsedErr.text, /\(alt\+o to expand\)/);
		assert.doesNotMatch(collapsedErr.text, /\x1b/);
	});
});
