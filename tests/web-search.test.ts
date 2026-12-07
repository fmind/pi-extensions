import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import type * as https from "node:https";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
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
			"[fec0::1]",
			"[ff02::1]",
			"fe80::1%eth0.10",
			"[::]",
			"[::1]",
			"[FE80::1]",
			"[FD00:EC2::254]",
			"[::ffff:127.0.0.1]",
			"[::FFFF:169.254.169.254]",
			"::ffff:0:10.0.0.1",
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

		// Custom lookup passes all validated targets when opts.all is requested
		let capturedAll: unknown;
		const captureReq = ((opts: https.RequestOptions, onRes?: (res: https.IncomingMessage) => void) => {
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
		assert.deepEqual(capturedAll, ok.targets);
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

			// Streaming/incomplete renderCall args must not throw
			const theme = {
				fg: (_c: string, t: string) => t,
				bg: (_c: string, t: string) => t,
				bold: (t: string) => t,
				italic: (t: string) => t,
			};
			assert.match(webSearch.renderCall!(undefined, theme).text, /\.\.\./);
			assert.match(webFetch.renderCall!(undefined, theme).text, /\.\.\./);
		} finally {
			(globalThis as any).fetch = origFetch;
			for (const [k, v] of Object.entries(envBackup)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	});
});
