import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";

export const THEME: Theme = {
	fg: (_color: string, text: string) => text,
	bg: (_color: string, text: string) => text,
	bold: (text: string) => text,
	italic: (text: string) => text,
};

export function makeCtx(cwd: string, overrides: Partial<ExtensionContext> = {}): ExtensionContext {
	return {
		cwd,
		mode: "tui",
		hasUI: false,
		isProjectTrusted: () => true,
		ui: {
			confirm: async () => true,
			notify: () => {},
			theme: THEME,
		},
		...overrides,
	};
}

export async function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => T | Promise<T>): Promise<T> {
	const previous: Record<string, string | undefined> = {};
	for (const [key, value] of Object.entries(overrides)) {
		previous[key] = process.env[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		return await fn();
	} finally {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

export function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

export async function waitForDead(pid: number, maxPolls = 40): Promise<boolean> {
	for (let i = 0; i < maxPolls; i++) {
		if (!isPidAlive(pid)) return true;
		await new Promise((r) => setTimeout(r, 25));
	}
	return !isPidAlive(pid);
}
