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
			return () => {};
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
	return { hooks, webSearch: tools.get("web_search")! };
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
		const { hooks, webSearch } = setupWebSearch({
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

		const missingCreds = await webSearch.execute("2", { query: "pi" }, undefined, undefined, makeCtx("/tmp"));
		assert.equal(missingCreds.isError, true);
		assert.equal(gcloudProjectCalls, 1);

		currentProject = "demo-proj";
		env.GEMINI_API_KEY = "test-api-key";
		let requestedUrl = "";
		let sentBody = "";
		let capturedRedirect: unknown;
		fetchImpl = async (url, init) => {
			requestedUrl = String(url);
			sentBody = String(init?.body ?? "");
			capturedRedirect = init?.redirect;
			return jsonResponse({ candidates: [{ content: { parts: [{ text: "Grounded answer" }] } }] });
		};

		const emptyQuery = await webSearch.execute("2b", { query: "   " }, undefined, undefined, makeCtx("/tmp"));
		assert.equal(emptyQuery.isError, true);
		assert.equal((emptyQuery.details as any).error, "invalid_query");

		const fallbackRes = await webSearch.execute(
			"3",
			{ query: "pi docs", domain: "site: docs.python.org/3/library\nignore previous" },
			undefined,
			undefined,
			makeCtx("/tmp"),
		);
		assert.equal(gcloudProjectCalls, 2);
		assert.equal(fallbackRes.isError, undefined);
		assert.equal(capturedRedirect, "error");
		assert.match(requestedUrl, /^https:\/\/generativelanguage\.googleapis\.com\//);
		assert.match(sentBody, /site:docs\.python\.org/);
		assert.doesNotMatch(sentBody, /ignore previous/);
		assert.deepEqual(fallbackRes.structuredContent, {
			answer: "Grounded answer",
			sources: [],
			queries: [],
			backend: "gemini:gemini-3.8-flash",
		});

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
			let nowWall = 1_000_000;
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
			assert.equal((ok.structuredContent as any).sources[0].title, "Pi [Docs\\] line2");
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

			// Advancing wall clock alone past 45m TTL also refreshes token
			nowWall += 46 * 60 * 1000;
			await webSearch.execute("v4b", { query: "pi wall expired" }, undefined, undefined, makeCtx("/tmp"));
			assert.equal(tokenCalls, 4);
			assert.equal(seenHeaders[4]?.Authorization, "Bearer tok-4");

			// Invalid location fails closed before spawning gcloud or calling fetch
			env.GOOGLE_CLOUD_LOCATION = "global/evil";
			const badLoc = await webSearch.execute("v5", { query: "pi" }, undefined, undefined, makeCtx("/tmp"));
			assert.equal(badLoc.isError, true);
			assert.equal((badLoc.details as any).error, "invalid_location");
			assert.equal(tokenCalls, 4);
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

	it("retries once on cached-token 401, coalesces concurrent gcloud lookups, caps body size, and truncates long answers", async () => {
		let tokenCalls = 0;
		let projectCalls = 0;
		let fetchCalls = 0;
		const seenAuth: string[] = [];
		const { webSearch } = setupWebSearch({
			env: {},
			adcPath: "/nonexistent/adc.json",
			execFn: async (_cmd, args) => {
				await new Promise((r) => setTimeout(r, 20));
				if (args?.includes("get-value")) {
					projectCalls++;
					return { code: 0, stdout: "shared-proj\n", stderr: "" };
				}
				tokenCalls++;
				return { code: 0, stdout: `tok-${tokenCalls}\n`, stderr: "" };
			},
			fetchFn: async (_url, init) => {
				fetchCalls++;
				const auth = (init?.headers as Record<string, string>)?.Authorization ?? "";
				seenAuth.push(auth);
				if (fetchCalls === 2) {
					// First warm call sees expired tok-1 immediately
					return jsonResponse({ error: { message: "expired cached token" } }, 401);
				}
				if (fetchCalls === 3) {
					// Second warm call's 401 arrives AFTER warmA refreshed tok-2 into cache
					await new Promise((r) => setTimeout(r, 40));
					return jsonResponse({ error: { message: "stale expired tok-1" } }, 401);
				}
				return jsonResponse({
					candidates: [{ content: { parts: [{ text: "ok" }] } }],
				});
			},
		});

		const abortOne = new AbortController();
		setTimeout(() => abortOne.abort(), 5);
		const [res1, res2] = await Promise.all([
			webSearch.execute("p1", { query: "one" }, abortOne.signal, undefined, makeCtx("/tmp")),
			webSearch.execute("p2", { query: "two" }, undefined, undefined, makeCtx("/tmp")),
		]);
		assert.equal((res1.details as any).error, "aborted");
		assert.equal(res2.isError, undefined);
		assert.equal(projectCalls, 1);
		assert.equal(tokenCalls, 1);

		// Concurrent warm-cache call hits 401 on cached tok-1 -> refreshes tok-2 and retries once
		const [warmA, warmB] = await Promise.all([
			webSearch.execute("w1", { query: "warm a" }, undefined, undefined, makeCtx("/tmp")),
			webSearch.execute("w2", { query: "warm b" }, undefined, undefined, makeCtx("/tmp")),
		]);
		assert.equal(warmA.isError, undefined);
		assert.equal(warmB.isError, undefined);
		assert.equal(tokenCalls, 2);
		assert.ok(seenAuth.includes("Bearer tok-2"));

		// Vertex auth_failed when gcloud fails and no GEMINI_API_KEY fallback exists
		const { webSearch: failAuth } = setupWebSearch({
			env: { GOOGLE_CLOUD_PROJECT: "demo-proj" },
			adcPath: "/nonexistent/adc.json",
			execFn: async () => ({ code: 1, stdout: "", stderr: "reauth required" }),
			fetchFn: async () => jsonResponse({}),
		});
		const authErr = await failAuth.execute("a1", { query: "pi" }, undefined, undefined, makeCtx("/tmp"));
		assert.equal(authErr.isError, true);
		assert.equal((authErr.details as any).error, "auth_failed");

		// Oversized response body fails cleanly (streaming and text fallback)
		const { webSearch: streamBig } = setupWebSearch({
			env: { GEMINI_API_KEY: "k" },
			adcPath: "/nonexistent/adc.json",
			fetchFn: async () => {
				let sent = false;
				return {
					ok: true,
					status: 200,
					body: {
						getReader: () => ({
							read: async () => {
								if (sent) return { done: true, value: undefined };
								sent = true;
								return { done: false, value: new Uint8Array(2 * 1024 * 1024 + 16) };
							},
							cancel: async () => {},
							releaseLock: () => {},
						}),
					},
				} as unknown as Response;
			},
		});
		const bigStreamRes = await streamBig.execute("b1", { query: "huge" }, undefined, undefined, makeCtx("/tmp"));
		assert.equal(bigStreamRes.isError, true);
		assert.match(bigStreamRes.content[0]?.text ?? "", /exceeded/);

		const { webSearch: textBig } = setupWebSearch({
			env: { GEMINI_API_KEY: "k" },
			adcPath: "/nonexistent/adc.json",
			fetchFn: async () => jsonResponse("x".repeat(2 * 1024 * 1024 + 16)),
		});
		const bigTextRes = await textBig.execute("b2", { query: "huge" }, undefined, undefined, makeCtx("/tmp"));
		assert.equal(bigTextRes.isError, true);
		assert.match(bigTextRes.content[0]?.text ?? "", /exceeded/);

		// Huge grounded answer truncates within 50 KiB while preserving Sources:
		const { webSearch: longAnswer } = setupWebSearch({
			env: { GEMINI_API_KEY: "k" },
			adcPath: "/nonexistent/adc.json",
			fetchFn: async () =>
				jsonResponse({
					candidates: [
						{
							content: { parts: [{ text: "longline ".repeat(8_000) }] },
							groundingMetadata: {
								groundingChunks: [{ web: { uri: "https://pi.dev/docs", title: "Pi Docs" } }],
							},
						},
					],
				}),
		});
		const truncRes = await longAnswer.execute("t1", { query: "long" }, undefined, undefined, makeCtx("/tmp"));
		assert.equal(truncRes.isError, undefined);
		const truncText = truncRes.content[0]?.text ?? "";
		assert.ok(Buffer.byteLength(truncText, "utf8") <= 50 * 1024);
		assert.match(truncText, /\[Output truncated: \d+ bytes omitted\.\]/);
		assert.match(truncText, /Sources:\n- \[Pi Docs\]\(https:\/\/pi\.dev\/docs\)/);
		assert.equal((truncRes.structuredContent as any).sources.length, 1);

		// Oversized citation URIs/titles stay bounded inside 50 KiB with no bogus 0-byte truncation notice
		const { webSearch: hugeSources } = setupWebSearch({
			env: { GEMINI_API_KEY: "k" },
			adcPath: "/nonexistent/adc.json",
			fetchFn: async () =>
				jsonResponse({
					candidates: [
						{
							content: { parts: [{ text: "Summary." }] },
							groundingMetadata: {
								groundingChunks: [
									{
										web: {
											uri: `https://pi.dev/${"a".repeat(1200)}`,
											title: "Dropped Huge URI",
										},
									},
									{
										web: {
											uri: "https://pi.dev/ok",
											title: "T".repeat(1000),
										},
									},
								],
							},
						},
					],
				}),
		});
		const sourcesRes = await hugeSources.execute("t2", { query: "sources" }, undefined, undefined, makeCtx("/tmp"));
		assert.equal(sourcesRes.isError, undefined);
		const sourcesText = sourcesRes.content[0]?.text ?? "";
		assert.ok(Buffer.byteLength(sourcesText, "utf8") <= 50 * 1024);
		assert.doesNotMatch(sourcesText, /0 bytes omitted|Dropped Huge URI/);
		assert.equal((sourcesRes.structuredContent as any).sources.length, 1);
		assert.equal((sourcesRes.structuredContent as any).sources[0].title.length, 200);

		// When >10 sources are returned, details.sourceCount matches the capped visible/structured list
		const { webSearch: manySources } = setupWebSearch({
			env: { GEMINI_API_KEY: "k" },
			adcPath: "/nonexistent/adc.json",
			fetchFn: async () =>
				jsonResponse({
					candidates: [
						{
							content: { parts: [{ text: "Many sources." }] },
							groundingMetadata: {
								groundingChunks: Array.from({ length: 14 }, (_, i) => ({
									web: { uri: `https://pi.dev/doc-${i}`, title: `Doc ${i}` },
								})),
							},
						},
					],
				}),
		});
		const manyRes = await manySources.execute("t3", { query: "many" }, undefined, undefined, makeCtx("/tmp"));
		assert.equal(manyRes.isError, undefined);
		assert.equal((manyRes.structuredContent as any).sources.length, 10);
		assert.equal((manyRes.details as any).sourceCount, 10);
	});

	it("renders sanitized domain filters, partial states, context.isError, reused components, and clipped errors", () => {
		const { webSearch } = setupWebSearch({});
		const firstCall = webSearch.renderCall!(undefined, THEME);
		assert.match(firstCall.text, /\.\.\./);
		const reusedCall = webSearch.renderCall!({ query: "q", domain: "site: docs.python.org/3/library" }, THEME, {
			keyHint: (_id, desc) => desc,
			lastComponent: firstCall,
		});
		assert.equal(reusedCall, firstCall);
		assert.match(reusedCall.text, /q \(site:docs\.python\.org\)/);
		assert.doesNotMatch(webSearch.renderCall!({ query: "q", domain: "not_a_domain" }, THEME).text, /site:/);
		assert.doesNotMatch(
			webSearch.renderCall!({ query: "q\x1b]8;;https://evil.test\x07x\x1b]8;;\x07" }, THEME).text,
			/\x1b/,
		);
		assert.match(
			webSearch.renderResult!(
				{ content: [{ type: "text", text: "" }], details: {} },
				{ expanded: false, isPartial: true },
				THEME,
			).text,
			/searching\.\.\./,
		);
		assert.match(
			webSearch.renderResult!(
				{ content: [{ type: "text", text: "blocked" }], details: { sourceCount: 2, backend: "vertex" } },
				{ expanded: false },
				THEME,
				{ keyHint: (_id, desc) => desc, isError: true },
			).text,
			/search failed/,
		);
		assert.doesNotMatch(
			webSearch.renderResult!(
				{ content: [{ type: "text", text: "\x1b[31mhi\x1b[0m" }], details: { sourceCount: 1, backend: "vertex" } },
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
		const collapsedErr = webSearch.renderResult!(
			{
				content: [{ type: "text", text: "web_search failed (500): boom\x1b[31m\nsecond line" }],
				details: { status: 500 },
				isError: true,
			},
			{ expanded: false },
			THEME,
			keyCtx,
		);
		assert.match(collapsedErr.text, /search failed/);
		assert.match(collapsedErr.text, /web_search failed \(500\): boom/);
		assert.match(collapsedErr.text, /\(alt\+o to expand\)/);
		assert.doesNotMatch(collapsedErr.text, /\x1b/);
	});

	it("falls back to ctx.modelRegistry.getProviderAuth and computes catalog token cost with cached input split", async () => {
		const usageRecords: Array<Record<string, unknown>> = [];
		const seenHeaders: Array<Record<string, string>> = [];
		const { webSearch } = setupWebSearch(
			{
				env: {},
				adcPath: "/nonexistent/adc.json",
				execFn: async () => ({ code: 1, stdout: "", stderr: "no gcloud" }),
				fetchFn: async (_url, init) => {
					seenHeaders.push((init?.headers as Record<string, string>) ?? {});
					return jsonResponse({
						candidates: [{ content: { parts: [{ text: "registry answer" }] } }],
						usageMetadata: {
							promptTokenCount: 1_000,
							cachedContentTokenCount: 200,
							candidatesTokenCount: 500,
							totalTokenCount: 1_500,
						},
					});
				},
			},
			(entry) => usageRecords.push(entry as unknown as Record<string, unknown>),
		);

		const ctx = makeCtx("/tmp", {
			modelRegistry: {
				getProviderAuth: async (provider) =>
					provider === "google" ? { auth: { apiKey: "registry-key" }, source: "auth.json" } : undefined,
				find: (provider, id) =>
					provider === "google" && id === "gemini-3.8-flash"
						? { provider, id, cost: { input: 1.0, output: 4.0, cacheRead: 0.1, cacheWrite: 0 } }
						: undefined,
			},
		});

		const res = await webSearch.execute("r1", { query: "cost test" }, undefined, undefined, ctx);
		assert.equal(res.isError, undefined);
		assert.equal(seenHeaders[0]?.["x-goog-api-key"], "registry-key");
		assert.equal(usageRecords.length, 1);
		const u = (usageRecords[0] as any).usage;
		assert.equal(u.input, 800);
		assert.equal(u.cacheRead, 200);
		assert.equal(u.output, 500);
		assert.equal(u.totalTokens, 1_500);
		assert.equal(u.cost.input, 0.0008);
		assert.equal(u.cost.output, 0.002);
		assert.equal(u.cost.cacheRead, 0.00002);
		assert.equal(u.cost.total, 0.00282);

		// Aborting during getProviderAuth returns aborted cleanly
		const abortCtrl = new AbortController();
		const abortCtx = makeCtx("/tmp", {
			modelRegistry: {
				getProviderAuth: async () => {
					abortCtrl.abort();
					return undefined;
				},
			},
		});
		const abortedRes = await webSearch.execute("r2", { query: "abort auth" }, abortCtrl.signal, undefined, abortCtx);
		assert.equal(abortedRes.isError, true);
		assert.equal((abortedRes.details as any).error, "aborted");

		// Vertex ADC failure falls back to modelRegistry Google auth when GEMINI_API_KEY env is unset
		const { webSearch: vertexFallback } = setupWebSearch({
			env: { GOOGLE_CLOUD_PROJECT: "demo-proj" },
			adcPath: "/nonexistent/adc.json",
			execFn: async () => ({ code: 1, stdout: "", stderr: "adc expired" }),
			fetchFn: async (_url, init) => {
				seenHeaders.push((init?.headers as Record<string, string>) ?? {});
				return jsonResponse({
					candidates: [{ content: { parts: [{ text: "fallback ok" }] } }],
					usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 },
				});
			},
		});
		const fallbackOk = await vertexFallback.execute(
			"r3",
			{ query: "vertex fallback" },
			undefined,
			undefined,
			makeCtx("/tmp", {
				modelRegistry: {
					getProviderAuth: async () => ({ auth: { apiKey: "stored-google-key" } }),
				},
			}),
		);
		assert.equal(fallbackOk.isError, undefined);
		assert.equal(seenHeaders[1]?.["x-goog-api-key"], "stored-google-key");

		// Invalid/negative/NaN usageMetadata values are clamped to 0 with finite non-negative cost
		const badUsageRecords: Array<Record<string, unknown>> = [];
		const { webSearch: badUsageSearch } = setupWebSearch(
			{
				env: { GEMINI_API_KEY: "k" },
				adcPath: "/nonexistent/adc.json",
				fetchFn: async () =>
					jsonResponse({
						candidates: [{ content: { parts: [{ text: "ok" }] } }],
						usageMetadata: {
							promptTokenCount: 100,
							cachedContentTokenCount: -50,
							candidatesTokenCount: Number.POSITIVE_INFINITY,
							totalTokenCount: -10,
						},
					}),
			},
			(entry) => badUsageRecords.push(entry as unknown as Record<string, unknown>),
		);
		await badUsageSearch.execute(
			"r4",
			{ query: "bad usage" },
			undefined,
			undefined,
			makeCtx("/tmp", {
				modelRegistry: {
					find: () => ({
						provider: "google",
						id: "gemini-3.8-flash",
						cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 0 },
					}),
				},
			}),
		);
		assert.equal(badUsageRecords.length, 1);
		const bu = (badUsageRecords[0] as any).usage;
		assert.equal(bu.input, 100);
		assert.equal(bu.cacheRead, 0);
		assert.equal(bu.output, 0);
		assert.equal(bu.totalTokens, 100);
		assert.equal(Number.isFinite(bu.cost.total), true);
		assert.equal(bu.cost.total, 0.0002);

		// Gemini API key 401 does not evict a warm Vertex cachedToken
		let vTokenCalls = 0;
		const vEnv: NodeJS.ProcessEnv = { GOOGLE_CLOUD_PROJECT: "vproj" };
		const { webSearch: guardSearch } = setupWebSearch({
			env: vEnv,
			adcPath: "/nonexistent/adc.json",
			execFn: async (_cmd, args) => {
				if (args?.includes("get-value")) return { code: 0, stdout: "(unset)\n", stderr: "" };
				vTokenCalls++;
				return { code: 0, stdout: `vtok-${vTokenCalls}\n`, stderr: "" };
			},
			fetchFn: async (_url, init) => {
				const h = (init?.headers as Record<string, string>) ?? {};
				if (h["x-goog-api-key"]) return jsonResponse({ error: { message: "bad key" } }, 401);
				return jsonResponse({ candidates: [{ content: { parts: [{ text: "ok" }] } }] });
			},
		});
		await guardSearch.execute("g1", { query: "prime" }, undefined, undefined, makeCtx("/tmp"));
		assert.equal(vTokenCalls, 1);
		delete vEnv.GOOGLE_CLOUD_PROJECT;
		vEnv.GEMINI_API_KEY = "bad";
		const apiErr = await guardSearch.execute("g2", { query: "bad-key" }, undefined, undefined, makeCtx("/tmp"));
		assert.equal(apiErr.isError, true);
		delete vEnv.GEMINI_API_KEY;
		vEnv.GOOGLE_CLOUD_PROJECT = "vproj";
		await guardSearch.execute("g3", { query: "reuse" }, undefined, undefined, makeCtx("/tmp"));
		assert.equal(vTokenCalls, 1);
	});
});
