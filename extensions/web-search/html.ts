/**
 * HTML5-aware readability extraction and UTF-8 truncation helpers for Pi's `web_fetch` tool.
 */

const HTML_ENTITIES: Readonly<Record<string, string>> = {
	nbsp: " ",
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	mdash: "\u2014",
	ndash: "\u2013",
	hellip: "\u2026",
	rsquo: "\u2019",
	lsquo: "\u2018",
	ldquo: "\u201c",
	rdquo: "\u201d",
};

const ENTITY_RE = /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi;
const ASCII_ALPHA_RE = /[A-Za-z]/;

const SKIP_CLOSE_PATTERNS: Readonly<Record<string, RegExp>> = {
	script: /<\/script(?=[\s>/])/gi,
	style: /<\/style(?=[\s>/])/gi,
	noscript: /<\/noscript(?=[\s>/])/gi,
	textarea: /<\/textarea(?=[\s>/])/gi,
	title: /<\/title(?=[\s>/])/gi,
	xmp: /<\/xmp(?=[\s>/])/gi,
	iframe: /<\/iframe(?=[\s>/])/gi,
	noembed: /<\/noembed(?=[\s>/])/gi,
	noframes: /<\/noframes(?=[\s>/])/gi,
};

const TOP_LEVEL_SKIP_TAGS = new Set(["script", "style", "noscript"]);
const NESTABLE_SKIP_TAGS = new Set(["svg", "template"]);

const BLOCK_HTML_TAGS = new Set([
	"p",
	"div",
	"li",
	"tr",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"section",
	"article",
	"blockquote",
	"pre",
]);

function decodeHtmlEntity(match: string, body: string): string {
	if (body[0] === "#") {
		const isHex = body[1] === "x" || body[1] === "X";
		const code = Number.parseInt(body.slice(isHex ? 2 : 1), isHex ? 16 : 10);
		if (
			!Number.isInteger(code) ||
			code < 0 ||
			code > 0x10ffff ||
			(code >= 0xd800 && code <= 0xdfff) ||
			(code < 0x20 && code !== 0x09 && code !== 0x0a) ||
			(code >= 0x7f && code <= 0x9f)
		) {
			return "";
		}
		return String.fromCodePoint(code);
	}
	const lower = body.toLowerCase();
	return Object.hasOwn(HTML_ENTITIES, lower) ? HTML_ENTITIES[lower]! : match;
}

function findCommentEnd(html: string, startAfterOpen: number): number {
	if (html[startAfterOpen] === ">") return startAfterOpen + 1;
	if (html.startsWith("->", startAfterOpen)) return startAfterOpen + 2;
	for (let j = startAfterOpen; j < html.length; j++) {
		if (html[j] !== "-") continue;
		if (html.startsWith("-->", j)) return j + 3;
		if (html.startsWith("--!>", j)) return j + 4;
	}
	return -1;
}

function findTagEnd(html: string, start: number): number {
	let quote: string | null = null;
	let lastNonWs = "";
	for (let j = start; j < html.length; j++) {
		const ch = html[j]!;
		if (quote) {
			if (ch === quote) {
				quote = null;
				lastNonWs = "";
			}
			continue;
		}
		if ((ch === '"' || ch === "'") && lastNonWs === "=") {
			quote = ch;
			lastNonWs = "";
			continue;
		}
		if (ch === ">") return j;
		if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") {
			lastNonWs = ch;
		}
	}
	return -1;
}

function parseTagInfo(rawTag: string): { tagName: string; isClose: boolean; rawTag: string } | null {
	if (rawTag.startsWith("/")) {
		if (rawTag.length < 2 || !ASCII_ALPHA_RE.test(rawTag[1]!)) return null;
		const rest = rawTag.slice(1);
		const nameEnd = rest.search(/[\s/]/);
		return { tagName: (nameEnd === -1 ? rest : rest.slice(0, nameEnd)).toLowerCase(), isClose: true, rawTag };
	}
	if (rawTag.length === 0 || !ASCII_ALPHA_RE.test(rawTag[0]!)) return null;
	const nameEnd = rawTag.search(/[\s/]/);
	return { tagName: (nameEnd === -1 ? rawTag : rawTag.slice(0, nameEnd)).toLowerCase(), isClose: false, rawTag };
}

function isSvgSelfClosing(rawTag: string): boolean {
	if (!rawTag.endsWith("/")) return false;
	let quote: string | null = null;
	let expectValue = false;
	let inUnquotedValue = false;
	for (let j = 3; j < rawTag.length; j++) {
		const ch = rawTag[j]!;
		if (quote) {
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
			inUnquotedValue = false;
			continue;
		}
		if (ch === "=") {
			if (!inUnquotedValue) expectValue = true;
			continue;
		}
		if (ch === '"' || ch === "'") {
			if (expectValue) {
				quote = ch;
				expectValue = false;
			} else {
				inUnquotedValue = true;
			}
			continue;
		}
		if (ch === "/") {
			if (expectValue) {
				expectValue = false;
				inUnquotedValue = true;
				continue;
			}
			if (inUnquotedValue) continue;
			if (j === rawTag.length - 1) return true;
			continue;
		}
		if (expectValue) {
			expectValue = false;
			inUnquotedValue = true;
		}
	}
	return false;
}

function matchTagAt(html: string, pos: number, tagName: string, isClose: boolean): boolean {
	const prefix = isClose ? `</${tagName}` : `<${tagName}`;
	if (pos + prefix.length >= html.length) return false;
	if (html.slice(pos, pos + prefix.length).toLowerCase() !== prefix) return false;
	const next = html[pos + prefix.length]!;
	return next === ">" || next === "/" || next === " " || next === "\t" || next === "\n" || next === "\r";
}

function skipScriptContent(html: string, start: number): number {
	let state: "normal" | "escaped" | "double" = "normal";
	for (let j = start; j < html.length; ) {
		if (state === "normal") {
			if (html.startsWith("<!--", j)) {
				state = "escaped";
				j += 4;
				continue;
			}
			if (matchTagAt(html, j, "script", true)) {
				const closeGt = findTagEnd(html, j + 1);
				return closeGt === -1 ? -1 : closeGt + 1;
			}
		} else if (state === "escaped") {
			if (html.startsWith("-->", j)) {
				state = "normal";
				j += 3;
				continue;
			}
			if (matchTagAt(html, j, "script", false)) {
				state = "double";
				j += 7;
				continue;
			}
			if (matchTagAt(html, j, "script", true)) {
				const closeGt = findTagEnd(html, j + 1);
				return closeGt === -1 ? -1 : closeGt + 1;
			}
		} else {
			if (html.startsWith("-->", j)) {
				state = "normal";
				j += 3;
				continue;
			}
			if (matchTagAt(html, j, "script", true)) {
				state = "escaped";
				j += 8;
				continue;
			}
		}
		j += 1;
	}
	return -1;
}

function skipRawText(html: string, start: number, tagName: string): number {
	if (tagName === "script") return skipScriptContent(html, start);
	const closeRe = SKIP_CLOSE_PATTERNS[tagName]!;
	closeRe.lastIndex = start;
	const match = closeRe.exec(html);
	if (!match) return -1;
	const closeGt = findTagEnd(html, match.index + 1);
	return closeGt === -1 ? -1 : closeGt + 1;
}

function advanceBogusTag(html: string, ltPos: number): number {
	const closeGt = html.indexOf(">", ltPos + 1);
	return closeGt === -1 ? -1 : closeGt + 1;
}

export function trimIncompleteUtf8Tail(buf: Buffer): Buffer {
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

export function htmlToReadableText(html: string): string {
	const out: string[] = [];
	let i = 0;
	let skipTag: string | null = null;
	let skipDepth = 0;
	while (i < html.length) {
		if (skipTag) {
			if (NESTABLE_SKIP_TAGS.has(skipTag)) {
				const nextLt = html.indexOf("<", i);
				if (nextLt === -1) break;
				if (html.startsWith("<!--", nextLt)) {
					const afterComment = findCommentEnd(html, nextLt + 4);
					if (afterComment === -1) break;
					i = afterComment;
					continue;
				}
				const nextCh = html[nextLt + 1];
				if (!nextCh) break;
				if (nextCh === "!" || nextCh === "?") {
					const afterBogus = advanceBogusTag(html, nextLt);
					if (afterBogus === -1) break;
					i = afterBogus;
					continue;
				}
				if (nextCh === "/") {
					if (!ASCII_ALPHA_RE.test(html[nextLt + 2] ?? "")) {
						const afterBogus = advanceBogusTag(html, nextLt);
						if (afterBogus === -1) break;
						i = afterBogus;
						continue;
					}
				} else if (!ASCII_ALPHA_RE.test(nextCh)) {
					i = nextLt + 1;
					continue;
				}
				const closeGt = findTagEnd(html, nextLt + 1);
				if (closeGt === -1) break;
				const info = parseTagInfo(html.slice(nextLt + 1, closeGt));
				if (info) {
					if (skipTag === "template" && !info.isClose && Object.hasOwn(SKIP_CLOSE_PATTERNS, info.tagName)) {
						const afterRaw = skipRawText(html, closeGt + 1, info.tagName);
						if (afterRaw === -1) break;
						i = afterRaw;
						continue;
					}
					if (info.tagName === skipTag) {
						if (info.isClose) {
							skipDepth--;
							if (skipDepth === 0) {
								skipTag = null;
								out.push(" ");
							}
						} else if (!(skipTag === "svg" && isSvgSelfClosing(info.rawTag))) {
							skipDepth++;
						}
					}
				}
				i = closeGt + 1;
				continue;
			}
			const afterRaw = skipRawText(html, i, skipTag);
			if (afterRaw === -1) break;
			skipTag = null;
			out.push(" ");
			i = afterRaw;
			continue;
		}
		if (html[i] !== "<") {
			const nextLt = html.indexOf("<", i);
			const end = nextLt === -1 ? html.length : nextLt;
			out.push(html.slice(i, end));
			i = end;
			continue;
		}
		if (html.startsWith("<!--", i)) {
			const afterComment = findCommentEnd(html, i + 4);
			if (afterComment === -1) break;
			out.push(" ");
			i = afterComment;
			continue;
		}
		const nextCh = html[i + 1];
		if (!nextCh) {
			out.push("<");
			break;
		}
		if (nextCh === "!" || nextCh === "?") {
			const afterBogus = advanceBogusTag(html, i);
			if (afterBogus === -1) break;
			out.push(" ");
			i = afterBogus;
			continue;
		}
		if (nextCh === "/") {
			if (!ASCII_ALPHA_RE.test(html[i + 2] ?? "")) {
				const afterBogus = advanceBogusTag(html, i);
				if (afterBogus === -1) break;
				out.push(" ");
				i = afterBogus;
				continue;
			}
		} else if (!ASCII_ALPHA_RE.test(nextCh)) {
			out.push("<");
			i += 1;
			continue;
		}
		const closeGt = findTagEnd(html, i + 1);
		if (closeGt === -1) break;
		const info = parseTagInfo(html.slice(i + 1, closeGt));
		if (info) {
			const { tagName, isClose, rawTag } = info;
			if (!isClose && TOP_LEVEL_SKIP_TAGS.has(tagName)) {
				skipTag = tagName;
				skipDepth = 1;
			} else if (!isClose && NESTABLE_SKIP_TAGS.has(tagName) && !(tagName === "svg" && isSvgSelfClosing(rawTag))) {
				skipTag = tagName;
				skipDepth = 1;
			} else if (tagName === "br" || (isClose && BLOCK_HTML_TAGS.has(tagName))) {
				out.push("\n");
			} else {
				out.push(" ");
			}
		}
		i = closeGt + 1;
	}
	return out
		.join("")
		.replace(ENTITY_RE, decodeHtmlEntity)
		.replace(/[ \t]+/g, " ")
		.replace(/ ?\n ?/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}
