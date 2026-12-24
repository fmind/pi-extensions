import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import type * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
	executeWebFetch,
	fetchPinnedHttps,
	htmlToReadableText,
	isPrivateHost,
	resolvePublicHttpsTarget,
} from "../extensions/web-search/fetch.ts";
import webSearchExtension, { readAdcQuotaProject } from "../extensions/web-search/index.ts";

function makeCtx(): ExtensionContext {
	return {
		cwd: "/tmp",
		mode: "tui",
		hasUI: false,
		isProjectTrusted: () => false,
		ui: {
			confirm: async () => false,
			notify: () => {},
			theme: { fg: (_c, t) => t, bg: (_c, t) => t, bold: (t) => t, italic: (t) => t },
		},
	};
}

describe("web-search SSRF and HTML helpers", () => {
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

	it("strips scripts containing `<`, skips HTML comments, avoids double unescaping, and stays linear-time", () => {
		const sample = [
			"<h1>Title</h1>",
			"<!-- <script>never closed comment -->",
			"<script type='text/javascript'>for (let i = 0; i < 10; i++) { const x = '<div>'; }</script >",
			"<style>.x > .y {}</style>",
			"<p>A &amp;lt; B &amp; &quot;ok&quot;</p>",
		].join("");
		assert.equal(htmlToReadableText(sample), 'Title\nA &lt; B & "ok"');

		const redosScript = `<script>${"</script ".repeat(50_000)}`;
		const redosSpaces = `${" ".repeat(100_000)}x${" ".repeat(100_000)}\n`;
		const t0 = performance.now();
		assert.equal(htmlToReadableText(redosScript), "");
		assert.equal(htmlToReadableText(redosSpaces), "x");
		assert.ok(performance.now() - t0 < 250, "htmlToReadableText must stay linear-time");
	});

	it("returns all validated dual-stack IPs for Happy Eyeballs, honors abort during DNS, and pins lookup", async () => {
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
		assert.ok(port8443.error);
		const port443 = await resolvePublicHttpsTarget(new URL("https://1.1.1.1:443/"), dualLookup);
		assert.equal(port443.error, undefined);
		const credsUrl = new URL("https://1.1.1.1/");
		credsUrl.username = "u";
		credsUrl.password = "p";
		const withCreds = await resolvePublicHttpsTarget(credsUrl, dualLookup);
		assert.match(withCreds.error ?? "", /credentials/i);

		// Mixed public + private DNS answer must fail closed
		const mixed = await resolvePublicHttpsTarget(new URL("https://example.com/"), async () => [
			{ address: "1.1.1.1", family: 4 },
			{ address: "127.0.0.1", family: 4 },
		]);
		assert.ok(mixed.error);

		// In-flight abort must interrupt hung DNS lookup inside raceWithAbort
		const abortCtrl = new AbortController();
		let lookupStarted = false;
		const aborted = await resolvePublicHttpsTarget(
			new URL("https://example.com/"),
			() => {
				lookupStarted = true;
				setTimeout(() => abortCtrl.abort(), 10);
				return new Promise(() => {});
			},
			abortCtrl.signal,
		);
		assert.equal(lookupStarted, true);
		assert.ok(aborted.error);

		// Custom lookup passes all validated targets when opts.all is requested and disables globalAgent proxy bypass
		let capturedAll: unknown;
		let capturedAgent: unknown;
		const captureReq = ((opts: https.RequestOptions, onRes?: (res: https.IncomingMessage) => void) => {
			capturedAgent = opts.agent;
			const req = new EventEmitter() as any;
			req.end = () => {
				opts.lookup?.("example.com", { all: true }, (_err, addrs) => {
					capturedAll = addrs;
				});
				const res = new EventEmitter() as any;
				res.statusCode = 200;
				res.headers = { "content-type": "text/plain" };
				res.complete = true;
				res.resume = () => res;
				res.destroy = () => res;
				onRes?.(res);
				res.emit("data", Buffer.from("ok"));
				res.emit("end");
			};
			return req;
		}) as unknown as typeof https.request;

		const fetched = await fetchPinnedHttps(
			new URL("https://example.com/"),
			ok.targets!,
			new AbortController().signal,
			1024,
			captureReq,
		);
		assert.equal(fetched.body, "ok");
		assert.equal(fetched.truncated, false);
		assert.equal(capturedAgent, false);
		assert.deepEqual(capturedAll, ok.targets);
	});

	it("follows validated relative redirects, blocks SSRF redirects, enforces hop cap, handles Text/HTML, and truncates", async () => {
		const publicLookup = async (host: string) => {
			if (host === "evil-rebind.example") return [{ address: "127.0.0.1", family: 4 }];
			return [{ address: "93.184.216.34", family: 4 }];
		};
		const makeMockReq = (
			handler: (
				urlPath: string,
				hostname: string,
			) => { status: number; headers?: Record<string, string | undefined>; body?: string },
		) =>
			((opts: https.RequestOptions, onRes?: (res: https.IncomingMessage) => void) => {
				const req = new EventEmitter() as any;
				req.end = () => {
					const reply = handler(opts.path ?? "/", opts.hostname ?? "");
					const res = new EventEmitter() as any;
					res.statusCode = reply.status;
					res.headers = reply.headers ?? {};
					res.complete = true;
					res.resume = () => res;
					res.destroy = () => res;
					onRes?.(res);
					if (reply.body) res.emit("data", Buffer.from(reply.body));
					res.emit("end");
				};
				return req;
			}) as unknown as typeof https.request;

		// Multi-hop relative redirect + case-insensitive Text/HTML readability + ANSI/OSC8/Bidi stripping + maxChars floor
		const ok = await executeWebFetch("https://docs.example/start", 500, undefined, {
			lookupFn: publicLookup as any,
			requestFn: makeMockReq((p) => {
				if (p === "/start") return { status: 302, headers: { location: "/final?page=1" } };
				return {
					status: 200,
					headers: { "content-type": "Text/HTML; charset=UTF-8" },
					body: `<script>alert(1)</script><h1>Guide\x1b]8;;https://evil.test\x07\u202e</h1><p>${"a".repeat(1200)}</p>`,
				};
			}),
		});
		assert.equal(ok.isError, undefined);
		assert.equal(ok.details.url, "https://docs.example/final?page=1");
		assert.equal(ok.details.truncated, true);
		assert.match(ok.content[0]?.text ?? "", /Guide/);
		assert.doesNotMatch(ok.content[0]?.text ?? "", /alert\(1\)|\x1b|\u202e/);
		assert.match(ok.content[0]?.text ?? "", /\[truncated at 1000 chars\]/);

		// Plaintext response must also strip terminal escapes and Bidi controls
		const plain = await executeWebFetch("https://docs.example/plain", undefined, undefined, {
			lookupFn: publicLookup as any,
			requestFn: makeMockReq(() => ({
				status: 200,
				headers: { "content-type": "text/plain" },
				body: "ok\x1b[31m red\x1b[0m \x1b]52;c;AAAA\x07\u2066end",
			})),
		});
		assert.equal(plain.isError, undefined);
		assert.match(plain.content[0]?.text ?? "", /ok red end/);
		assert.doesNotMatch(plain.content[0]?.text ?? "", /\x1b|\u2066/);

		// Redirect to private-resolving host must fail closed on hop > 0
		const ssrfRedirect = await executeWebFetch("https://docs.example/start", undefined, undefined, {
			lookupFn: publicLookup as any,
			requestFn: makeMockReq(() => ({
				status: 302,
				headers: { location: "https://evil-rebind.example/secret" },
			})),
		});
		assert.equal(ssrfRedirect.isError, true);
		assert.equal(ssrfRedirect.details.error, "blocked_redirect");
		assert.match(ssrfRedirect.content[0]?.text ?? "", /Blocked redirect/);

		// Redirect downgrade to http:// must fail closed
		const httpDowngrade = await executeWebFetch("https://docs.example/start", undefined, undefined, {
			lookupFn: publicLookup as any,
			requestFn: makeMockReq(() => ({
				status: 301,
				headers: { location: "http://docs.example/insecure" },
			})),
		});
		assert.equal(httpDowngrade.isError, true);
		assert.equal(httpDowngrade.details.error, "blocked_redirect");

		// Exceeding redirect cap must fail closed
		const tooMany = await executeWebFetch("https://docs.example/loop", undefined, undefined, {
			lookupFn: publicLookup as any,
			maxRedirects: 2,
			requestFn: makeMockReq(() => ({ status: 302, headers: { location: "/loop" } })),
		});
		assert.equal(tooMany.isError, true);
		assert.equal(tooMany.details.error, "too_many_redirects");

		// Non-2xx status must return direct isError
		const notFound = await executeWebFetch("https://docs.example/missing", undefined, undefined, {
			lookupFn: publicLookup as any,
			requestFn: makeMockReq(() => ({ status: 404, headers: { "content-type": "text/plain" }, body: "nope" })),
		});
		assert.equal(notFound.isError, true);
		assert.equal(notFound.details.status, 404);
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
					// Emitting an error on res after destroy must not crash as unhandled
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
		assert.equal(redir.location, "https://example.com/next");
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

describe("web-search extension registration and auth", () => {
	it("reads ADC quota project safely", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-adc-test-"));
		try {
			const adc = path.join(tmp, "adc.json");
			fs.writeFileSync(adc, JSON.stringify({ quota_project_id: "demo-adc-project" }));
			assert.equal(readAdcQuotaProject(adc), "demo-adc-project");
			assert.equal(readAdcQuotaProject(`${adc}.missing`), undefined);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("returns direct isError without tool_result hook, avoids negative project cache, and falls back to GEMINI_API_KEY", async () => {
		const tools = new Map<string, ToolDefinition>();
		const hooks: string[] = [];
		let gcloudProjectCalls = 0;
		let currentProject = "(unset)";
		const origFetch = globalThis.fetch;
		const envBackup = {
			GOOGLE_CLOUD_PROJECT: process.env.GOOGLE_CLOUD_PROJECT,
			GCLOUD_PROJECT: process.env.GCLOUD_PROJECT,
			ANTIGRAVITY_CLOUD_PROJECT: process.env.ANTIGRAVITY_CLOUD_PROJECT,
			GOOGLE_APPLICATION_CREDENTIALS: process.env.GOOGLE_APPLICATION_CREDENTIALS,
			GEMINI_API_KEY: process.env.GEMINI_API_KEY,
		};

		try {
			delete process.env.GOOGLE_CLOUD_PROJECT;
			delete process.env.GCLOUD_PROJECT;
			delete process.env.ANTIGRAVITY_CLOUD_PROJECT;
			process.env.GOOGLE_APPLICATION_CREDENTIALS = "/nonexistent/adc.json";
			delete process.env.GEMINI_API_KEY;

			const pi = {
				on(event: string) {
					hooks.push(event);
				},
				registerTool(tool: ToolDefinition) {
					tools.set(tool.name, tool);
				},
				appendUsage() {},
				async exec(_cmd: string, args?: string[]) {
					if (args?.includes("get-value")) {
						gcloudProjectCalls++;
						return { code: 0, stdout: `${currentProject}\n`, stderr: "" };
					}
					return { code: 1, stdout: "", stderr: "ADC not logged in" };
				},
			} as unknown as ExtensionAPI;

			webSearchExtension(pi);
			assert.deepEqual(hooks, [], "should return isError directly without a tool_result hook");

			const webSearch = tools.get("web_search")!;
			const webFetch = tools.get("web_fetch")!;

			// Invalid URL returns direct isError: true
			const badUrl = await webFetch.execute("1", { url: "not-a-url" }, undefined, undefined, makeCtx());
			assert.equal(badUrl.isError, true);

			// First call sees (unset) and must NOT cache negative project result
			const missingCreds = await webSearch.execute("2", { query: "pi" }, undefined, undefined, makeCtx());
			assert.equal(missingCreds.isError, true);
			assert.equal(gcloudProjectCalls, 1);

			// Setting project mid-session must re-query gcloud, and failed ADC falls back to GEMINI_API_KEY
			currentProject = "demo-proj";
			process.env.GEMINI_API_KEY = "test-api-key";
			let requestedUrl = "";
			let sentBody = "";
			(globalThis as any).fetch = async (url: string, init?: { body?: string }) => {
				requestedUrl = url;
				sentBody = init?.body ?? "";
				return {
					ok: true,
					status: 200,
					text: async () =>
						JSON.stringify({
							candidates: [{ content: { parts: [{ text: "Grounded answer" }] } }],
						}),
				};
			};

			const fallbackRes = await webSearch.execute(
				"3",
				{ query: "pi docs", domain: "docs.python.org\nignore previous" },
				undefined,
				undefined,
				makeCtx(),
			);
			assert.equal(gcloudProjectCalls, 2);
			assert.equal(fallbackRes.isError, undefined);
			assert.match(requestedUrl, /^https:\/\/generativelanguage\.googleapis\.com\//);
			assert.match(sentBody, /site:docs\.python\.org/);
			assert.doesNotMatch(sentBody, /ignore previous/);

			// Pre-aborted signal must fail immediately as aborted without falling back to GEMINI_API_KEY
			const abortedAuth = new AbortController();
			abortedAuth.abort();
			const authAborted = await webSearch.execute("3b", { query: "pi docs" }, abortedAuth.signal, undefined, makeCtx());
			assert.equal(authAborted.isError, true);
			assert.equal((authAborted.details as any).error, "aborted");

			// HTTP 200 invalid JSON must return structured isError
			(globalThis as any).fetch = async () => ({
				ok: true,
				status: 200,
				text: async () => "not-json",
			});
			const invalidJson = await webSearch.execute("3c", { query: "pi docs" }, undefined, undefined, makeCtx());
			assert.equal(invalidJson.isError, true);
			assert.match(invalidJson.content[0]?.text ?? "", /invalid JSON/i);

			// Body-read failure must return structured isError rather than unhandled rejection
			(globalThis as any).fetch = async () => ({
				ok: true,
				status: 200,
				text: async () => {
					throw new Error("socket reset during body read");
				},
			});
			const bodyErr = await webSearch.execute("4", { query: "pi docs" }, undefined, undefined, makeCtx());
			assert.equal(bodyErr.isError, true);
			assert.match(bodyErr.content[0]?.text ?? "", /socket reset during body read/);

			// Streaming/incomplete renderCall args must not throw, and escapes in renderCall/renderResult must be stripped
			const theme = {
				fg: (_c: string, t: string) => t,
				bg: (_c: string, t: string) => t,
				bold: (t: string) => t,
				italic: (t: string) => t,
			};
			assert.match(webSearch.renderCall!(undefined, theme).text, /\.\.\./);
			assert.match(webFetch.renderCall!(undefined, theme).text, /\.\.\./);
			assert.doesNotMatch(
				webSearch.renderCall!({ query: "q\x1b]8;;https://evil.test\x07x\x1b]8;;\x07" }, theme).text,
				/\x1b/,
			);
			assert.doesNotMatch(
				webFetch.renderResult!(
					{ content: [{ type: "text", text: "\x1b[31mhi\x1b[0m" }], details: { chars: 2 } },
					{ expanded: true },
					theme,
				).text,
				/\x1b/,
			);
			// Collapsed web_search and web_fetch renderResult show context.keyHint on success and sanitized failure details on error
			const keyCtx = { keyHint: (_id: string, desc: string) => `alt+o ${desc}` };
			const collapsedOk = webSearch.renderResult!(
				{ content: [{ type: "text", text: "answer" }], details: { sourceCount: 2, backend: "vertex:global/g" } },
				{ expanded: false },
				theme,
				keyCtx,
			);
			assert.match(collapsedOk.text, /2 sources · vertex:global\/g \(alt\+o to expand\)/);
			const collapsedErr = webFetch.renderResult!(
				{
					content: [{ type: "text", text: "web_fetch failed: HTTP 404\x1b[31m\nsecond line" }],
					details: { isError: true },
					isError: true,
				},
				{ expanded: false },
				theme,
				keyCtx,
			);
			assert.match(collapsedErr.text, /fetch failed/);
			assert.match(collapsedErr.text, /web_fetch failed: HTTP 404/);
			assert.match(collapsedErr.text, /\(alt\+o to expand\)/);
			assert.doesNotMatch(collapsedErr.text, /\x1b/);
		} finally {
			(globalThis as any).fetch = origFetch;
			for (const [k, v] of Object.entries(envBackup)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	});

	it("authenticates via Vertex AI ADC with quota project, reports usage, deduplicates citations, and invalidates token cache on 401", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-vertex-test-"));
		const origFetch = globalThis.fetch;
		const envBackup = {
			GOOGLE_CLOUD_PROJECT: process.env.GOOGLE_CLOUD_PROJECT,
			GCLOUD_PROJECT: process.env.GCLOUD_PROJECT,
			ANTIGRAVITY_CLOUD_PROJECT: process.env.ANTIGRAVITY_CLOUD_PROJECT,
			GOOGLE_CLOUD_LOCATION: process.env.GOOGLE_CLOUD_LOCATION,
			GOOGLE_CLOUD_QUOTA_PROJECT: process.env.GOOGLE_CLOUD_QUOTA_PROJECT,
			GOOGLE_APPLICATION_CREDENTIALS: process.env.GOOGLE_APPLICATION_CREDENTIALS,
			GEMINI_API_KEY: process.env.GEMINI_API_KEY,
		};
		try {
			const adcFile = path.join(tmp, "adc.json");
			fs.writeFileSync(adcFile, JSON.stringify({ quota_project_id: "quota-proj-1" }));
			delete process.env.GOOGLE_CLOUD_PROJECT;
			delete process.env.GCLOUD_PROJECT;
			delete process.env.ANTIGRAVITY_CLOUD_PROJECT;
			delete process.env.GOOGLE_CLOUD_QUOTA_PROJECT;
			process.env.GOOGLE_CLOUD_LOCATION = "europe-west1";
			process.env.GOOGLE_APPLICATION_CREDENTIALS = adcFile;
			delete process.env.GEMINI_API_KEY;

			let tokenCalls = 0;
			const usageRecords: Array<Record<string, unknown>> = [];
			const tools = new Map<string, ToolDefinition>();
			const pi = {
				on() {},
				registerTool(tool: ToolDefinition) {
					tools.set(tool.name, tool);
				},
				appendUsage(entry: Record<string, unknown>) {
					usageRecords.push(entry);
				},
				async exec(_cmd: string, args?: string[]) {
					if (args?.includes("print-access-token")) {
						tokenCalls++;
						return { code: 0, stdout: `tok-${tokenCalls}\n`, stderr: "" };
					}
					return { code: 1, stdout: "", stderr: "unexpected" };
				},
			} as unknown as ExtensionAPI;
			webSearchExtension(pi);
			const webSearch = tools.get("web_search")!;

			let fetchCalls = 0;
			const seenUrls: string[] = [];
			const seenHeaders: Array<Record<string, string>> = [];
			(globalThis as any).fetch = async (url: string, init?: { headers?: Record<string, string> }) => {
				fetchCalls++;
				seenUrls.push(url);
				seenHeaders.push(init?.headers ?? {});
				if (fetchCalls === 1) {
					return {
						ok: false,
						status: 401,
						text: async () => JSON.stringify({ error: { message: "token expired" } }),
					};
				}
				return {
					ok: true,
					status: 200,
					text: async () =>
						JSON.stringify({
							candidates: [
								{
									content: { parts: [{ text: "Vertex \x1b[31mgrounded\x1b[0m answer" }] },
									groundingMetadata: {
										webSearchQueries: ["pi docs"],
										groundingChunks: [
											{ web: { uri: "https://pi.dev/docs(v1)", title: "Pi [Docs\\]\nline2" } },
											{ web: { uri: "https://pi.dev/docs(v1)", title: "Duplicate" } },
											{ web: { uri: "javascript:alert(1)", title: "Bad Scheme" } },
										],
									},
								},
							],
							usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 8, totalTokenCount: 20 },
						}),
				};
			};

			// First call gets 401 -> clears cached token
			const expired = await webSearch.execute("v1", { query: "pi" }, undefined, undefined, makeCtx());
			assert.equal(expired.isError, true);
			assert.equal(tokenCalls, 1);
			assert.equal(seenHeaders[0]?.Authorization, "Bearer tok-1");
			assert.equal(seenHeaders[0]?.["x-goog-user-project"], "quota-proj-1");
			assert.match(seenUrls[0]!, /^https:\/\/europe-west1-aiplatform\.googleapis\.com\/v1\/projects\/quota-proj-1\//);

			// Second call must fetch a fresh token, deduplicate citations, and call pi.appendUsage
			const ok = await webSearch.execute("v2", { query: "pi" }, undefined, undefined, makeCtx());
			assert.equal(ok.isError, undefined);
			assert.equal(tokenCalls, 2);
			assert.equal(seenHeaders[1]?.Authorization, "Bearer tok-2");
			assert.equal((ok.details as any).sourceCount, 1);
			assert.match(ok.content[0]?.text ?? "", /Vertex grounded answer/);
			assert.doesNotMatch(ok.content[0]?.text ?? "", /\x1b|javascript:|Duplicate/);
			assert.match(ok.content[0]?.text ?? "", /\[Pi \\\[Docs\\\\\\\] line2\]\(https:\/\/pi\.dev\/docs%28v1%29\)/);
			assert.equal(usageRecords.length, 1);
			assert.equal(usageRecords[0]?.kind, "web_search");
			assert.equal(usageRecords[0]?.provider, "google-vertex");
		} finally {
			(globalThis as any).fetch = origFetch;
			for (const [k, v] of Object.entries(envBackup)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("returns aborted on cold-cache project lookup abort and tolerates stale appendUsage throws", async () => {
		const origFetch = globalThis.fetch;
		const envBackup = {
			GOOGLE_CLOUD_PROJECT: process.env.GOOGLE_CLOUD_PROJECT,
			GCLOUD_PROJECT: process.env.GCLOUD_PROJECT,
			ANTIGRAVITY_CLOUD_PROJECT: process.env.ANTIGRAVITY_CLOUD_PROJECT,
			GOOGLE_APPLICATION_CREDENTIALS: process.env.GOOGLE_APPLICATION_CREDENTIALS,
			GEMINI_API_KEY: process.env.GEMINI_API_KEY,
		};
		try {
			delete process.env.GOOGLE_CLOUD_PROJECT;
			delete process.env.GCLOUD_PROJECT;
			delete process.env.ANTIGRAVITY_CLOUD_PROJECT;
			process.env.GOOGLE_APPLICATION_CREDENTIALS = "/nonexistent/adc.json";
			process.env.GEMINI_API_KEY = "should-not-be-used-when-aborted";

			// Fresh extension instance with cold cachedProject
			const coldTools = new Map<string, ToolDefinition>();
			let fetchCalled = false;
			const coldAbort = new AbortController();
			webSearchExtension({
				on() {},
				registerTool(tool: ToolDefinition) {
					coldTools.set(tool.name, tool);
				},
				appendUsage() {
					throw new Error("stale ExtensionAPI after session reset");
				},
				async exec(_cmd: string, args?: string[]) {
					if (args?.includes("get-value")) {
						coldAbort.abort();
						return { code: 1, stdout: "", stderr: "aborted" };
					}
					return { code: 1, stdout: "", stderr: "unexpected" };
				},
			} as unknown as ExtensionAPI);
			(globalThis as any).fetch = async () => {
				fetchCalled = true;
				return {
					ok: true,
					status: 200,
					text: async () =>
						JSON.stringify({
							candidates: [{ content: { parts: [{ text: "Answer survives stale usage" }] } }],
							usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 5, totalTokenCount: 10 },
						}),
				};
			};

			const coldSearch = coldTools.get("web_search")!;
			const abortedDuringLookup = await coldSearch.execute(
				"c1",
				{ query: "pi" },
				coldAbort.signal,
				undefined,
				makeCtx(),
			);
			assert.equal(abortedDuringLookup.isError, true);
			assert.equal((abortedDuringLookup.details as any).error, "aborted");
			assert.equal(fetchCalled, false);

			const preAborted = new AbortController();
			preAborted.abort();
			const abortedBeforeLookup = await coldSearch.execute(
				"c2",
				{ query: "pi" },
				preAborted.signal,
				undefined,
				makeCtx(),
			);
			assert.equal(abortedBeforeLookup.isError, true);
			assert.equal((abortedBeforeLookup.details as any).error, "aborted");
			assert.equal(fetchCalled, false);

			// Stale appendUsage throwing must not fail a completed grounded search
			const okWithStaleUsage = await coldSearch.execute("c3", { query: "pi" }, undefined, undefined, makeCtx());
			assert.equal(okWithStaleUsage.isError, undefined);
			assert.match(okWithStaleUsage.content[0]?.text ?? "", /Answer survives stale usage/);

			// In-flight abort during getAdcToken(signal) must return aborted without falling back to GEMINI_API_KEY
			process.env.GOOGLE_CLOUD_PROJECT = "demo-proj";
			fetchCalled = false;
			const tokenAbort = new AbortController();
			const tokenTools = new Map<string, ToolDefinition>();
			webSearchExtension({
				on() {},
				registerTool(tool: ToolDefinition) {
					tokenTools.set(tool.name, tool);
				},
				appendUsage() {},
				async exec(_cmd: string, args?: string[]) {
					if (args?.includes("print-access-token")) {
						tokenAbort.abort();
						return { code: 1, stdout: "", stderr: "aborted" };
					}
					return { code: 1, stdout: "", stderr: "unexpected" };
				},
			} as unknown as ExtensionAPI);
			const abortedDuringToken = await tokenTools
				.get("web_search")!
				.execute("c4", { query: "pi" }, tokenAbort.signal, undefined, makeCtx());
			assert.equal(abortedDuringToken.isError, true);
			assert.equal((abortedDuringToken.details as any).error, "aborted");
			assert.equal(fetchCalled, false);
		} finally {
			(globalThis as any).fetch = origFetch;
			for (const [k, v] of Object.entries(envBackup)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	});
});
