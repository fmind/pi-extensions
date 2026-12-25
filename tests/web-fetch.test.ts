import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type * as https from "node:https";
import { describe, it } from "node:test";
import {
	executeWebFetch,
	fetchPinnedHttps,
	htmlToReadableText,
	isPrivateHost,
	resolvePublicHttpsTarget,
} from "../extensions/web-search/fetch.ts";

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

	it("strips repeated script/style/noscript blocks, comments, and avoids double unescaping", () => {
		const sample = [
			"<h1>Title</h1>",
			"<!-- <script>never closed comment -->",
			"<script type='text/javascript'>for (let i = 0; i < 10; i++) { const x = '<div>'; }</script >",
			"<style>.x > .y {}</style>",
			"<noscript><p>hidden</p></noscript>",
			"<p>A &amp;lt; B &amp; &quot;ok&quot;</p>",
			"<script>x()</script><p>After</p><script>y()</script>",
		].join("");
		assert.equal(htmlToReadableText(sample), 'Title\nA &lt; B & "ok"\nAfter');

		const manyScripts = `${"<script>var a=1;</script>".repeat(500)}<p>keep</p>`;
		assert.equal(htmlToReadableText(manyScripts), "keep");
		assert.equal(htmlToReadableText(`<script>${"</script ".repeat(1_000)}`), "");
		assert.equal(htmlToReadableText(`${" ".repeat(10_000)}x${" ".repeat(10_000)}\n`), "x");
	});

	it("classifies blocked, dns_failed, and aborted target resolution separately and sends Accept-Encoding: identity", async () => {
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
		assert.equal(capturedAcceptEncoding, "identity");
		assert.deepEqual(capturedAll, ok.targets);
	});

	it("follows validated redirects, distinguishes DNS/abort redirect errors, and rejects compressed or binary bodies", async () => {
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
		assert.doesNotMatch(ok.content[0]?.text ?? "", /alert\(1\)|\x1b|\u202e/);
		assert.match(ok.content[0]?.text ?? "", /\[truncated at 1000 chars\]/);

		// Allowed structured content types pass
		for (const ct of ["application/json", "application/atom+xml; charset=utf-8", "application/yaml"]) {
			const res = await executeWebFetch("https://docs.example/data", undefined, undefined, {
				lookupFn: publicLookup as any,
				requestFn: makeMockRequest(() => ({ status: 200, headers: { "content-type": ct }, body: "ok" })),
			});
			assert.equal(res.isError, undefined, `expected allowed content-type: ${ct}`);
		}

		// Compressed response rejected
		const gzip = await executeWebFetch("https://docs.example/gz", undefined, undefined, {
			lookupFn: publicLookup as any,
			requestFn: makeMockRequest(() => ({
				status: 200,
				headers: { "content-type": "text/plain", "content-encoding": "gzip" },
				body: Buffer.from([0x1f, 0x8b, 0x08]),
			})),
		});
		assert.equal(gzip.isError, true);
		assert.equal(gzip.details?.error, "unsupported_encoding");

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
	});
});
