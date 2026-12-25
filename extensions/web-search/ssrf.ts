/**
 * Pure SSRF IPv4/IPv6 validation and public DNS target resolution for Pi's `web_fetch` tool.
 */

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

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

export interface ValidatedTarget {
	address: string;
	family: 4 | 6;
}

export type TargetResolveErrorKind = "blocked" | "dns_failed" | "aborted";

export function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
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
