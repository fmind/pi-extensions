// Ambient type declarations for Pi 1.11.0 extension hosts and Node built-ins checked via `tsc --noEmit`.

declare namespace NodeJS {
	type ProcessEnv = Record<string, string | undefined>;
	type Signals = string;
	interface ReadableStream {
		on(event: string, listener: (...args: any[]) => void): this;
		once?(event: string, listener: (...args: any[]) => void): this;
		setEncoding(encoding: string): this;
		resume?(): this;
		destroy?(err?: Error): this;
	}
	interface WritableStream {
		readonly writable: boolean;
		readonly isTTY?: boolean;
		write(chunk: string | Uint8Array): boolean;
		end(chunk?: string | Uint8Array): void;
		on?(event: string, listener: (...args: any[]) => void): this;
	}
}

declare interface Buffer extends Uint8Array {
	readonly byteLength: number;
	toString(encoding?: string): string;
	subarray(start?: number, end?: number): Buffer;
}

declare var Buffer: {
	from(input: string | Uint8Array | readonly number[], encoding?: string): Buffer;
	concat(list: readonly Uint8Array[], totalLength?: number): Buffer;
	byteLength(str: string, encoding?: string): number;
};

declare var process: {
	readonly platform: string;
	readonly argv: string[];
	readonly execPath: string;
	readonly env: NodeJS.ProcessEnv;
	readonly stdout: NodeJS.WritableStream;
	readonly stderr: NodeJS.WritableStream;
	cwd(): string;
	kill(pid: number, signal?: string | number): boolean;
};

declare module "node:assert/strict" {
	const assert: {
		equal<T>(actual: unknown, expected: T, message?: string): asserts actual is T;
		notEqual(actual: unknown, expected: unknown, message?: string): void;
		deepEqual(actual: unknown, expected: unknown, message?: string): void;
		ok(value: unknown, message?: string): asserts value;
		match(str: string, regexp: RegExp, message?: string): void;
		doesNotMatch(str: string, regexp: RegExp, message?: string): void;
		throws(block: () => unknown, error?: RegExp | Error, message?: string): void;
		rejects(
			block: Promise<unknown> | (() => Promise<unknown>),
			error?: RegExp | Error,
			message?: string,
		): Promise<void>;
	};
	export default assert;
}

declare module "node:child_process" {
	export interface ChildProcessWithoutNullStreams {
		readonly pid?: number;
		readonly stdin: NodeJS.WritableStream;
		readonly stdout: NodeJS.ReadableStream;
		readonly stderr: NodeJS.ReadableStream;
		readonly exitCode: number | null;
		readonly signalCode: NodeJS.Signals | null;
		readonly killed: boolean;
		kill(signal?: string | number): boolean;
		on(event: string, listener: (...args: any[]) => void): this;
		once(event: string, listener: (...args: any[]) => void): this;
	}
	export function spawn(
		command: string,
		args?: readonly string[],
		options?: Record<string, unknown>,
	): ChildProcessWithoutNullStreams;
}

declare module "node:crypto" {
	export interface Hash {
		update(data: string | Uint8Array): this;
		digest(encoding: "hex"): string;
	}
	export function createHash(algorithm: string): Hash;
}

declare module "node:dns/promises" {
	export function lookup(
		hostname: string,
		options: { all: true; verbatim?: boolean },
	): Promise<Array<{ address: string; family: number }>>;
}

declare module "node:events" {
	export class EventEmitter {
		on(event: string, listener: (...args: any[]) => void): this;
		once(event: string, listener: (...args: any[]) => void): this;
		emit(event: string, ...args: any[]): boolean;
	}
}

declare module "node:fs" {
	export interface Dirent {
		readonly name: string;
		isFile(): boolean;
		isDirectory(): boolean;
		isSymbolicLink(): boolean;
	}
	export interface Stats {
		readonly size: number;
		isFile(): boolean;
		isDirectory(): boolean;
		isSymbolicLink(): boolean;
	}
	export const promises: {
		mkdtemp(prefix: string): Promise<string>;
		writeFile(p: string, data: string | Uint8Array, options?: Record<string, unknown> | string): Promise<void>;
	};
	export function existsSync(p: string): boolean;
	export function lstatSync(p: string): Stats;
	export function mkdirSync(p: string, options?: { recursive?: boolean }): string | undefined;
	export function mkdtempSync(prefix: string): string;
	export function readdirSync(p: string, options: { withFileTypes: true }): Dirent[];
	export function readFileSync(p: string, encoding: "utf8" | "utf-8"): string;
	export function realpathSync(p: string): string;
	export function rmSync(p: string, options?: { recursive?: boolean; force?: boolean }): void;
	export function statSync(p: string): Stats;
	export function symlinkSync(target: string, p: string): void;
	export function writeFileSync(p: string, data: string | Uint8Array, options?: Record<string, unknown> | string): void;
}

declare module "node:https" {
	export interface IncomingMessage extends NodeJS.ReadableStream {
		readonly statusCode?: number;
		readonly headers: Record<string, string | string[] | undefined>;
		readonly complete: boolean;
		resume(): this;
		destroy(error?: Error): this;
	}
	export interface ClientRequest {
		on(event: string, listener: (...args: any[]) => void): this;
		end(): void;
		destroy(error?: Error): this;
	}
	export interface RequestOptions {
		protocol?: string;
		hostname?: string;
		port?: number | string;
		path?: string;
		method?: string;
		agent?: boolean | unknown;
		servername?: string;
		headers?: Record<string, string>;
		signal?: AbortSignal;
		lookup?: (
			hostname: string,
			options: any,
			callback: (err: Error | null, address: any, family?: number) => void,
		) => void;
	}
	export function request(options: RequestOptions, callback?: (res: IncomingMessage) => void): ClientRequest;
}

declare module "node:module" {
	export function registerHooks(hooks: {
		resolve?: (
			specifier: string,
			context: Record<string, unknown>,
			nextResolve: (specifier: string, context?: Record<string, unknown>) => any,
		) => any;
		load?: (
			url: string,
			context: Record<string, unknown>,
			nextLoad: (url: string, context?: Record<string, unknown>) => any,
		) => any;
	}): void;
}

declare module "node:net" {
	export function isIP(input: string): 0 | 4 | 6;
}

declare module "node:os" {
	export function homedir(): string;
	export function tmpdir(): string;
}

declare module "node:path" {
	export const sep: string;
	export function basename(p: string, suffix?: string): string;
	export function dirname(p: string): string;
	export function isAbsolute(p: string): boolean;
	export function join(...paths: string[]): string;
	export function relative(from: string, to: string): string;
	export function resolve(...paths: string[]): string;
}

declare module "node:test" {
	export function describe(name: string, fn: () => void | Promise<void>): void;
	export function it(name: string, fn: () => void | Promise<void>): void;
}

declare module "node:url" {
	export function pathToFileURL(p: string): URL;
}

declare module "node:zlib" {
	export interface ZlibTransform {
		on(event: string, listener: (...args: any[]) => void): this;
		write(chunk: Uint8Array): boolean;
		end(): void;
		flush?(kind?: number, callback?: () => void): void;
		destroy(error?: Error): this;
	}
	export function createGunzip(): ZlibTransform;
	export function createInflate(): ZlibTransform;
	export function createBrotliDecompress(): ZlibTransform;
	export function gzipSync(buf: Uint8Array | string): Buffer;
	export function deflateSync(buf: Uint8Array | string): Buffer;
	export function brotliCompressSync(buf: Uint8Array | string): Buffer;
}

declare module "typebox" {
	export const Type: {
		Object(props: Record<string, any>, opts?: Record<string, unknown>): any;
		Optional(schema: any): any;
		String(opts?: Record<string, unknown>): any;
		Number(opts?: Record<string, unknown>): any;
		Boolean(opts?: Record<string, unknown>): any;
		Array(items: any, opts?: Record<string, unknown>): any;
	};
}

declare module "@earendil-works/pi-agent-core" {
	export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	export interface AgentToolResult<T = any> {
		content: Array<{ type: string; text?: string; [key: string]: any }>;
		details: T;
		structuredContent?: unknown;
		isError?: boolean;
	}
}

declare module "@earendil-works/pi-ai" {
	export interface UsageCost {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	}
	export interface Usage {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cacheWrite1h?: number;
		reasoning?: number;
		totalTokens: number;
		cost: UsageCost;
	}
	export interface TextContent {
		type: "text";
		text: string;
	}
	export interface UserMessage {
		role: "user";
		content: string | Array<TextContent | Record<string, any>>;
		timestamp?: number;
	}
	export interface AssistantMessage {
		role: "assistant";
		content: Array<TextContent | Record<string, any>>;
		provider?: string;
		model?: string;
		stopReason?: string;
		errorMessage?: string;
		usage?: {
			input?: number;
			output?: number;
			cacheRead?: number;
			cacheWrite?: number;
			cacheWrite1h?: number;
			reasoning?: number;
			totalTokens?: number;
			cost?: { total?: number; [key: string]: number | undefined };
		};
	}
	export type Message =
		| UserMessage
		| AssistantMessage
		| {
				role: "toolResult";
				toolName: string;
				toolCallId?: string;
				content?: any;
				isError?: boolean;
				details?: any;
				[key: string]: any;
		  }
		| { role: string; content?: any; [key: string]: any };
	export interface Model<T = any> {
		provider: string;
		id: string;
		name?: string;
		api?: T;
		baseUrl?: string;
		cost?: {
			input: number;
			output: number;
			cacheRead: number;
			cacheWrite: number;
		};
	}
	export function StringEnum<T extends readonly string[]>(values: T, opts?: Record<string, unknown>): any;
}

declare module "@earendil-works/pi-tui" {
	export class Text {
		readonly text: string;
		constructor(text: string, paddingX?: number, paddingY?: number);
		setText?(text: string): void;
	}
	export class Container {
		readonly children: any[];
		addChild(child: any): void;
	}
	export class Markdown {
		readonly text: string;
		constructor(text: string, paddingX?: number, paddingY?: number, theme?: any);
	}
	export class Spacer {
		readonly lines: number;
		constructor(lines?: number);
	}
}

declare module "@earendil-works/pi-coding-agent" {
	import type { AgentToolResult, ThinkingLevel } from "@earendil-works/pi-agent-core";
	import type { Model, Usage } from "@earendil-works/pi-ai";
	export const CONFIG_DIR_NAME: string;
	export const DEFAULT_MAX_BYTES: number;
	export const DEFAULT_MAX_LINES: number;
	export type JsonAgentSessionEvent = Record<string, any>;
	export type ToolExposure = "direct" | "model-only" | "codemode" | "deferred" | "hidden";
	export interface ToolAnnotations {
		readOnlyHint?: boolean;
		destructiveHint?: boolean;
		idempotentHint?: boolean;
		openWorldHint?: boolean;
	}
	export interface UsageRecord {
		kind: string;
		provider: string;
		model: string;
		usage: Usage;
		note?: string;
	}
	export interface BuildSystemPromptOptions {
		selectedTools?: string[];
		hiddenTools?: string[];
		sections: Record<string, string>;
		[key: string]: any;
	}
	export interface BeforeAgentStartEvent {
		messageType?: "user" | "custom";
		prompt?: string;
		systemPrompt: string;
		systemPromptOptions: BuildSystemPromptOptions;
	}
	export interface AgentSettledEvent {
		aborted?: boolean;
	}
	export interface UiPromptStartEvent {
		reason?: "ui_prompt";
		kind?: "select" | "confirm" | "input" | "editor" | "custom";
		title?: string;
	}
	export interface SessionShutdownEvent {
		reason?: "quit" | "reload" | "new" | "resume" | "fork";
		targetSessionFile?: string;
	}
	export function getAgentDir(): string;
	export function parseFrontmatter<T = Record<string, any>>(content: string): { frontmatter: T; body: string };
	export function formatReadLineRange(offset?: unknown, limit?: unknown): string;
	export function getMarkdownTheme(): any;
	export function truncateHead(
		text: string,
		opts?: { maxLines?: number; maxBytes?: number },
	): {
		content: string;
		truncated: boolean;
		firstLineExceedsLimit?: boolean;
		totalBytes: number;
		outputBytes: number;
	};
	export interface Theme {
		fg(color: string, text: string): string;
		bg(color: string, text: string): string;
		bold(text: string): string;
		italic(text: string): string;
	}
	export interface ToolRenderContext {
		keyHint(keybinding: string, description: string): string;
		keyText?(keybinding: string): string;
		expanded?: boolean;
		isPartial?: boolean;
		isError?: boolean;
		argsComplete?: boolean;
		durationMs?: number;
		lastComponent?: unknown;
	}
	export interface ModelRegistry {
		find?(provider: string, id: string): Model<any> | undefined;
		getProviderAuth?(provider: string): Promise<{ auth?: { apiKey?: string }; source?: string } | undefined>;
	}
	export interface CommandOptions {
		description?: string;
		getArgumentCompletions?: (prefix: string) => Array<{ value: string; label: string }> | null;
		handler: (args: string, ctx: ExtensionContext) => void | Promise<void>;
	}
	export interface ExtensionContext {
		readonly cwd: string;
		readonly mode: "tui" | "rpc" | "json" | "print";
		readonly hasUI: boolean;
		readonly signal?: AbortSignal;
		readonly model?: Model<any>;
		readonly modelRegistry?: ModelRegistry;
		readonly thinkingLevel?: ThinkingLevel;
		getSystemPrompt?(): string;
		isProjectTrusted(): boolean;
		ui: {
			confirm(title: string, message: string, options?: { signal?: AbortSignal; timeout?: number }): Promise<boolean>;
			notify(message: string, level?: "info" | "warning" | "error"): void;
			theme: Theme;
		};
	}
	export interface ToolDefinition {
		name: string;
		label?: string;
		description: string;
		promptSnippet?: string;
		promptGuidelines?: string[];
		exposure?: ToolExposure;
		annotations?: ToolAnnotations;
		parameters: any;
		outputSchema?: any;
		execute(
			toolCallId: string,
			params: any,
			signal: AbortSignal | undefined,
			onUpdate: ((partial: AgentToolResult<any>) => void) | undefined,
			ctx: ExtensionContext,
		): Promise<AgentToolResult<any>>;
		renderCall?(args: any, theme: Theme, context?: ToolRenderContext): any;
		renderResult?(
			result: AgentToolResult<any>,
			options: { expanded: boolean; isPartial?: boolean },
			theme: Theme,
			context?: ToolRenderContext,
		): any;
	}
	export interface ExtensionAPI {
		on(event: "before_agent_start", handler: (event: BeforeAgentStartEvent, ctx: ExtensionContext) => any): () => void;
		on(event: "agent_settled", handler: (event: AgentSettledEvent, ctx: ExtensionContext) => any): () => void;
		on(event: "ui_prompt_start", handler: (event: UiPromptStartEvent, ctx: ExtensionContext) => any): () => void;
		on(event: "session_shutdown", handler: (event: SessionShutdownEvent, ctx: ExtensionContext) => any): () => void;
		on(event: string, handler: (event: any, ctx: ExtensionContext) => any): () => void;
		registerTool(tool: ToolDefinition): void;
		registerCommand?(name: string, options: CommandOptions): void;
		appendUsage(entry: UsageRecord): void;
		getSessionName?(): string | undefined;
		getCommands?(): Array<{ name: string }>;
		exec(
			command: string,
			args?: string[],
			options?: { cwd?: string; timeout?: number; signal?: AbortSignal },
		): Promise<{ code: number; stdout: string; stderr: string }>;
	}
}
