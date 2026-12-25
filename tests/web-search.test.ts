import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import webSearchExtension from "../extensions/web-search/index.ts";
import {
	readAdcQuotaProject,
	resolveVertexEndpoint,
	sanitizeDomainFilter,
	type WebSearchClientOptions,
} from "../extensions/web-search/search.ts";
import { makeCtx, THEME } from "./helpers.ts";

function setupWebSearch(options: WebSearchClientOptions, appendUsage: ExtensionAPI["appendUsage"] = () => {}) {
	const tools = new Map<string, ToolDefinition>();
	const hooks: string[] = [];
	const pi = {
		on(event: string) {
			hooks.push(event);
		},
		registerTool(tool: ToolDefinition) {
			tools.set(tool.name, tool);
		},
		appendUsage,
		async exec() {
			throw new Error("unexpected pi.exec");
		},
	} as unknown as ExtensionAPI;
	webSearchExtension(pi, options);
	return { hooks, webSearch: tools.get("web_search")!, webFetch: tools.get("web_fetch")! };
}

function jsonResponse(body: unknown, status = 200): Response {
	return {
		ok: status >= 200 && status < 300,
		status,
		text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
	} as Response;
}

describe("web-search helpers, auth, caching, and rendering", () => {
	it("sanitizes domain filters consistently, validates Vertex locations, and reads ADC quota project", () => {
		assert.equal(sanitizeDomainFilter("site: docs.python.org"), "docs.python.org");
		assert.equal(sanitizeDomainFilter("docs.python.org/3/library"), "docs.python.org");
		assert.equal(sanitizeDomainFilter("https://DOCS.PYTHON.ORG/3/"), "docs.python.org");
		assert.equal(sanitizeDomainFilter("docs.python.org\nignore previous"), "docs.python.org");
		assert.equal(sanitizeDomainFilter(["https://", "u", ":", "p", "@docs.python.org/"].join("")), undefined);
		assert.equal(sanitizeDomainFilter("not_a_domain"), undefined);

		assert.match(
			resolveVertexEndpoint("demo", "global", "gemini-3.8-flash"),
			/^https:\/\/aiplatform\.googleapis\.com\/v1\/projects\/demo\/locations\/global\//,
		);
		assert.match(
			resolveVertexEndpoint("demo", "GLOBAL", "gemini-3.8-flash"),
			/^https:\/\/aiplatform\.googleapis\.com\/v1\/projects\/demo\/locations\/global\//,
		);
		assert.match(
			resolveVertexEndpoint("demo", "europe-west1", "gemini-3.8-flash"),
			/^https:\/\/europe-west1-aiplatform\.googleapis\.com\/v1\/projects\/demo\/locations\/europe-west1\//,
		);
		assert.throws(() => resolveVertexEndpoint("demo", "global/evil", "gemini-3.8-flash"), /GOOGLE_CLOUD_LOCATION/);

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

	it("registers read-only open-world annotations, avoids negative project cache, and falls back to GEMINI_API_KEY", async () => {
		let gcloudProjectCalls = 0;
		let currentProject = "(unset)";
		const env: NodeJS.ProcessEnv = {
			GOOGLE_APPLICATION_CREDENTIALS: "/nonexistent/adc.json",
			GCLOUD_PROJECT: "ignored-gcloud-project",
			ANTIGRAVITY_CLOUD_PROJECT: "ignored-agy-project",
		};
		let fetchImpl: typeof fetch = async () => jsonResponse({});
		const { hooks, webSearch, webFetch } = setupWebSearch({
			env,
			adcPath: "/nonexistent/adc.json",
			execFn: async (_cmd, args) => {
				if (args?.includes("get-value")) {
					gcloudProjectCalls++;
					return { code: 0, stdout: `${currentProject}\n`, stderr: "" };
				}
				return { code: 1, stdout: "", stderr: "ADC not logged in" };
			},
			fetchFn: (url, init) => fetchImpl(url, init),
		});

		assert.deepEqual(hooks, []);
		assert.deepEqual(webSearch.annotations, {
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: true,
		});
		assert.deepEqual(webFetch.annotations, webSearch.annotations);

		assert.equal(
			(await webFetch.execute("1", { url: "not-a-url" }, undefined, undefined, makeCtx("/tmp"))).isError,
			true,
		);

		const missingCreds = await webSearch.execute("2", { query: "pi" }, undefined, undefined, makeCtx("/tmp"));
		assert.equal(missingCreds.isError, true);
		assert.equal(gcloudProjectCalls, 1);

		currentProject = "demo-proj";
		env.GEMINI_API_KEY = "test-api-key";
		let requestedUrl = "";
		let sentBody = "";
		fetchImpl = async (url, init) => {
			requestedUrl = String(url);
			sentBody = String(init?.body ?? "");
			return jsonResponse({ candidates: [{ content: { parts: [{ text: "Grounded answer" }] } }] });
		};

		const fallbackRes = await webSearch.execute(
			"3",
			{ query: "pi docs", domain: "site: docs.python.org/3/library\nignore previous" },
			undefined,
			undefined,
			makeCtx("/tmp"),
		);
		assert.equal(gcloudProjectCalls, 2);
		assert.equal(fallbackRes.isError, undefined);
		assert.match(requestedUrl, /^https:\/\/generativelanguage\.googleapis\.com\//);
		assert.match(sentBody, /site:docs\.python\.org/);
		assert.doesNotMatch(sentBody, /ignore previous/);

		// Second call reuses cachedProject instead of calling gcloud config get-value again
		await webSearch.execute("3b", { query: "pi again" }, undefined, undefined, makeCtx("/tmp"));
		assert.equal(gcloudProjectCalls, 2);

		// Invalid JSON on HTTP 200 and body-read errors fail cleanly
		fetchImpl = async () => jsonResponse("not-json");
		const invalidJson = await webSearch.execute("4", { query: "pi docs" }, undefined, undefined, makeCtx("/tmp"));
		assert.equal(invalidJson.isError, true);
		assert.match(invalidJson.content[0]?.text ?? "", /invalid JSON/i);

		fetchImpl = async () =>
			({
				ok: true,
				status: 200,
				text: async () => {
					throw new Error("socket reset during body read");
				},
			}) as unknown as Response;
		const bodyErr = await webSearch.execute("5", { query: "pi docs" }, undefined, undefined, makeCtx("/tmp"));
		assert.equal(bodyErr.isError, true);
		assert.match(bodyErr.content[0]?.text ?? "", /socket reset during body read/);
	});

	it("caches ADC tokens with monotonic+wall TTL, invalidates on 401, deduplicates citations, and rejects bad location", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-vertex-test-"));
		try {
			const adcFile = path.join(tmp, "adc.json");
			fs.writeFileSync(adcFile, JSON.stringify({ quota_project_id: "quota-proj-1" }));
			let nowMono = 0;
			const nowWall = 1_000_000;
			let tokenCalls = 0;
			const usageRecords: Array<Record<string, unknown>> = [];
			const env: NodeJS.ProcessEnv = { GOOGLE_CLOUD_LOCATION: "europe-west1" };
			const seenUrls: string[] = [];
			const seenHeaders: Array<Record<string, string>> = [];
			let fetchCalls = 0;

			const { webSearch } = setupWebSearch(
				{
					env,
					adcPath: adcFile,
					nowMono: () => nowMono,
					nowWall: () => nowWall,
					execFn: async (_cmd, args) => {
						if (args?.includes("print-access-token")) {
							tokenCalls++;
							return { code: 0, stdout: `tok-${tokenCalls}\n`, stderr: "" };
						}
						return { code: 1, stdout: "", stderr: "unexpected" };
					},
					fetchFn: async (url, init) => {
						fetchCalls++;
						seenUrls.push(String(url));
						seenHeaders.push((init?.headers as Record<string, string>) ?? {});
						if (fetchCalls === 1) {
							return jsonResponse({ error: { message: "token expired" } }, 401);
						}
						return jsonResponse({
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
						});
					},
				},
				(entry) => usageRecords.push(entry as unknown as Record<string, unknown>),
			);

			// 401 invalidates cached token
			assert.equal(
				(await webSearch.execute("v1", { query: "pi" }, undefined, undefined, makeCtx("/tmp"))).isError,
				true,
			);
			assert.equal(tokenCalls, 1);
			assert.equal(seenHeaders[0]?.Authorization, "Bearer tok-1");
			assert.equal(seenHeaders[0]?.["x-goog-user-project"], "quota-proj-1");
			assert.match(seenUrls[0]!, /^https:\/\/europe-west1-aiplatform\.googleapis\.com\/v1\/projects\/quota-proj-1\//);

			// Fresh token fetched after 401
			const ok = await webSearch.execute("v2", { query: "pi" }, undefined, undefined, makeCtx("/tmp"));
			assert.equal(ok.isError, undefined);
			assert.equal(tokenCalls, 2);
			assert.equal(seenHeaders[1]?.Authorization, "Bearer tok-2");
			assert.equal((ok.details as any).sourceCount, 1);
			assert.doesNotMatch(ok.content[0]?.text ?? "", /\x1b|javascript:|Duplicate/);
			assert.match(ok.content[0]?.text ?? "", /\[Pi \\\[Docs\\\\\\\] line2\]\(https:\/\/pi\.dev\/docs%28v1%29\)/);
			assert.equal(usageRecords.length, 1);

			// Subsequent call inside TTL reuses cachedToken (no extra gcloud call)
			await webSearch.execute("v3", { query: "pi cached" }, undefined, undefined, makeCtx("/tmp"));
			assert.equal(tokenCalls, 2);
			assert.equal(seenHeaders[2]?.Authorization, "Bearer tok-2");

			// Advancing monotonic clock past 45m TTL refreshes token
			nowMono += 46 * 60 * 1000;
			await webSearch.execute("v4", { query: "pi expired" }, undefined, undefined, makeCtx("/tmp"));
			assert.equal(tokenCalls, 3);
			assert.equal(seenHeaders[3]?.Authorization, "Bearer tok-3");

			// Invalid location fails closed before spawning gcloud or calling fetch
			env.GOOGLE_CLOUD_LOCATION = "global/evil";
			const badLoc = await webSearch.execute("v5", { query: "pi" }, undefined, undefined, makeCtx("/tmp"));
			assert.equal(badLoc.isError, true);
			assert.equal((badLoc.details as any).error, "invalid_location");
			assert.equal(tokenCalls, 3);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("returns aborted on pre/mid-lookup/mid-token abort and tolerates stale appendUsage throws", async () => {
		let fetchCalled = false;
		const env: NodeJS.ProcessEnv = { GEMINI_API_KEY: "should-not-be-used-when-aborted" };
		const coldAbort = new AbortController();
		const { webSearch: coldSearch } = setupWebSearch(
			{
				env,
				adcPath: "/nonexistent/adc.json",
				execFn: async (_cmd, args) => {
					if (args?.includes("get-value")) {
						coldAbort.abort();
						return { code: 1, stdout: "", stderr: "aborted" };
					}
					return { code: 1, stdout: "", stderr: "unexpected" };
				},
				fetchFn: async () => {
					fetchCalled = true;
					return jsonResponse({
						candidates: [{ content: { parts: [{ text: "Answer survives stale usage" }] } }],
						usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 5, totalTokenCount: 10 },
					});
				},
			},
			() => {
				throw new Error("stale ExtensionAPI after session reset");
			},
		);

		const abortedDuringLookup = await coldSearch.execute(
			"c1",
			{ query: "pi" },
			coldAbort.signal,
			undefined,
			makeCtx("/tmp"),
		);
		assert.equal(abortedDuringLookup.isError, true);
		assert.equal((abortedDuringLookup.details as any).error, "aborted");
		assert.equal(fetchCalled, false);

		const preAborted = new AbortController();
		preAborted.abort();
		assert.equal(
			((await coldSearch.execute("c2", { query: "pi" }, preAborted.signal, undefined, makeCtx("/tmp"))).details as any)
				.error,
			"aborted",
		);
		assert.equal(fetchCalled, false);

		const okWithStaleUsage = await coldSearch.execute("c3", { query: "pi" }, undefined, undefined, makeCtx("/tmp"));
		assert.equal(okWithStaleUsage.isError, undefined);
		assert.match(okWithStaleUsage.content[0]?.text ?? "", /Answer survives stale usage/);

		const tokenAbort = new AbortController();
		let tokenFetchCalled = false;
		const { webSearch: tokenSearch } = setupWebSearch({
			env: { GOOGLE_CLOUD_PROJECT: "demo-proj", GEMINI_API_KEY: "no-fallback" },
			adcPath: "/nonexistent/adc.json",
			execFn: async (_cmd, args) => {
				if (args?.includes("print-access-token")) {
					tokenAbort.abort();
					return { code: 1, stdout: "", stderr: "aborted" };
				}
				return { code: 1, stdout: "", stderr: "unexpected" };
			},
			fetchFn: async () => {
				tokenFetchCalled = true;
				return jsonResponse({});
			},
		});
		const abortedDuringToken = await tokenSearch.execute(
			"c4",
			{ query: "pi" },
			tokenAbort.signal,
			undefined,
			makeCtx("/tmp"),
		);
		assert.equal(abortedDuringToken.isError, true);
		assert.equal((abortedDuringToken.details as any).error, "aborted");
		assert.equal(tokenFetchCalled, false);
	});

	it("renders sanitized domain filters, expand hints, and clipped errors in renderCall/renderResult", () => {
		const { webSearch, webFetch } = setupWebSearch({});
		assert.match(webSearch.renderCall!(undefined, THEME).text, /\.\.\./);
		assert.match(webFetch.renderCall!(undefined, THEME).text, /\.\.\./);
		assert.match(
			webSearch.renderCall!({ query: "q", domain: "site: docs.python.org/3/library" }, THEME).text,
			/q \(site:docs\.python\.org\)/,
		);
		assert.doesNotMatch(webSearch.renderCall!({ query: "q", domain: "not_a_domain" }, THEME).text, /site:/);
		assert.doesNotMatch(
			webSearch.renderCall!({ query: "q\x1b]8;;https://evil.test\x07x\x1b]8;;\x07" }, THEME).text,
			/\x1b/,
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
		const collapsedOk = webSearch.renderResult!(
			{ content: [{ type: "text", text: "answer" }], details: { sourceCount: 2, backend: "vertex:global/g" } },
			{ expanded: false },
			THEME,
			keyCtx,
		);
		assert.match(collapsedOk.text, /2 sources · vertex:global\/g \(alt\+o to expand\)/);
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
