/**
 * Lightweight HTML readability extraction for Pi's `web_fetch` tool.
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
const HTML_WS_OR_SLASH_RE = /[ \t\n\r\f/]/;

// HTML5 §13.2.5.8/15: only ASCII whitespace (not JS `\s` Unicode spaces) terminates tag names.
const SKIP_CLOSE_PATTERNS: Readonly<Record<string, RegExp>> = {
	script: /<\/script(?=[ \t\n\r\f>/])/gi,
	style: /<\/style(?=[ \t\n\r\f>/])/gi,
	noscript: /<\/noscript(?=[ \t\n\r\f>/])/gi,
	textarea: /<\/textarea(?=[ \t\n\r\f>/])/gi,
	title: /<\/title(?=[ \t\n\r\f>/])/gi,
	xmp: /<\/xmp(?=[ \t\n\r\f>/])/gi,
	iframe: /<\/iframe(?=[ \t\n\r\f>/])/gi,
	noembed: /<\/noembed(?=[ \t\n\r\f>/])/gi,
	noframes: /<\/noframes(?=[ \t\n\r\f>/])/gi,
};

const TOP_LEVEL_SKIP_TAGS = new Set(["script", "style", "noscript", "iframe", "noembed", "noframes", "title", "xmp"]);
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

interface TagInfo {
	tagName: string;
	isClose: boolean;
	selfClosing: boolean;
}

type HtmlToken =
	| { kind: "eof" }
	| { kind: "comment" | "bogus" | "literal"; next: number }
	| { kind: "tag"; next: number; info: TagInfo | null };

function isHtmlWhitespace(ch: string): boolean {
	return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

// HTML5 §13.2.5.8 uses ASCII-only lowercasing so U+212A (Kelvin sign) never folds to "k".
function asciiLower(value: string): string {
	return value.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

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

// HTML5 §13.2.5.6–38 attribute tokenizer tracking tag end and self-closing state in one pass.
function scanTagEnd(html: string, start: number): { closeGt: number; selfClosing: boolean } | null {
	const isClose = html[start] === "/";
	let j = isClose ? start + 1 : start;
	let state:
		| "tagName"
		| "beforeAttrName"
		| "attrName"
		| "afterAttrName"
		| "beforeAttrValue"
		| "doubleQuoted"
		| "singleQuoted"
		| "unquoted"
		| "selfClosing" = "tagName";
	for (; j < html.length; j++) {
		const ch = html[j]!;
		switch (state) {
			case "tagName":
				if (ch === ">") return { closeGt: j, selfClosing: false };
				if (ch === "/") state = "selfClosing";
				else if (isHtmlWhitespace(ch)) state = "beforeAttrName";
				break;
			case "beforeAttrName":
				if (isHtmlWhitespace(ch)) break;
				if (ch === ">") return { closeGt: j, selfClosing: false };
				if (ch === "/") state = "selfClosing";
				else state = "attrName";
				break;
			case "attrName":
				if (ch === ">") return { closeGt: j, selfClosing: false };
				if (ch === "/") state = "selfClosing";
				else if (isHtmlWhitespace(ch)) state = "afterAttrName";
				else if (ch === "=") state = "beforeAttrValue";
				break;
			case "afterAttrName":
				if (isHtmlWhitespace(ch)) break;
				if (ch === ">") return { closeGt: j, selfClosing: false };
				if (ch === "/") state = "selfClosing";
				else if (ch === "=") state = "beforeAttrValue";
				else state = "attrName";
				break;
			case "beforeAttrValue":
				if (isHtmlWhitespace(ch)) break;
				if (ch === ">") return { closeGt: j, selfClosing: false };
				if (ch === '"') state = "doubleQuoted";
				else if (ch === "'") state = "singleQuoted";
				else state = "unquoted";
				break;
			case "doubleQuoted":
				if (ch === '"') state = "beforeAttrName";
				break;
			case "singleQuoted":
				if (ch === "'") state = "beforeAttrName";
				break;
			case "unquoted":
				if (ch === ">") return { closeGt: j, selfClosing: false };
				if (isHtmlWhitespace(ch)) state = "beforeAttrName";
				break;
			case "selfClosing":
				if (ch === ">") return { closeGt: j, selfClosing: !isClose };
				state = "beforeAttrName";
				j--;
				break;
		}
	}
	return null;
}

function parseTagInfo(rawTag: string, selfClosing: boolean): TagInfo | null {
	if (rawTag.startsWith("/")) {
		if (rawTag.length < 2 || !ASCII_ALPHA_RE.test(rawTag[1]!)) return null;
		const rest = rawTag.slice(1);
		const nameEnd = rest.search(HTML_WS_OR_SLASH_RE);
		return {
			tagName: asciiLower(nameEnd === -1 ? rest : rest.slice(0, nameEnd)),
			isClose: true,
			selfClosing: false,
		};
	}
	if (rawTag.length === 0 || !ASCII_ALPHA_RE.test(rawTag[0]!)) return null;
	const nameEnd = rawTag.search(HTML_WS_OR_SLASH_RE);
	return {
		tagName: asciiLower(nameEnd === -1 ? rawTag : rawTag.slice(0, nameEnd)),
		isClose: false,
		selfClosing,
	};
}

function matchTagAt(html: string, pos: number, tagName: string, isClose: boolean): boolean {
	const prefix = isClose ? `</${tagName}` : `<${tagName}`;
	if (pos + prefix.length >= html.length) return false;
	if (asciiLower(html.slice(pos, pos + prefix.length)) !== prefix) return false;
	const next = html[pos + prefix.length]!;
	return next === ">" || next === "/" || isHtmlWhitespace(next);
}

function skipScriptContent(html: string, start: number): number {
	let state: "normal" | "escaped" | "double" = "normal";
	for (let j = start; j < html.length; ) {
		if (state === "normal") {
			if (html.startsWith("<!--", j)) {
				let k = j + 4;
				while (html[k] === "-") k++;
				if (html[k] === ">") {
					j = k + 1;
					continue;
				}
				state = "escaped";
				j = k;
				continue;
			}
			if (matchTagAt(html, j, "script", true)) {
				const end = scanTagEnd(html, j + 1);
				return end ? end.closeGt + 1 : -1;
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
				const end = scanTagEnd(html, j + 1);
				return end ? end.closeGt + 1 : -1;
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

function findRawClose(html: string, start: number, tagName: string): { start: number; end: number } | null {
	const closeRe = SKIP_CLOSE_PATTERNS[tagName]!;
	closeRe.lastIndex = start;
	const match = closeRe.exec(html);
	if (!match) return null;
	const end = scanTagEnd(html, match.index + 1);
	return end ? { start: match.index, end: end.closeGt + 1 } : null;
}

function skipRawText(html: string, start: number, tagName: string): number {
	if (tagName === "script") return skipScriptContent(html, start);
	return findRawClose(html, start, tagName)?.end ?? -1;
}

function advanceBogusTag(html: string, ltPos: number): number {
	const closeGt = html.indexOf(">", ltPos + 1);
	return closeGt === -1 ? -1 : closeGt + 1;
}

function scanHtmlToken(html: string, pos: number, allowCdata: boolean): HtmlToken {
	if (html.startsWith("<!--", pos)) {
		const afterComment = findCommentEnd(html, pos + 4);
		return afterComment === -1 ? { kind: "eof" } : { kind: "comment", next: afterComment };
	}
	if (allowCdata && html.startsWith("<![CDATA[", pos)) {
		const cdataEnd = html.indexOf("]]>", pos + 9);
		return cdataEnd === -1 ? { kind: "eof" } : { kind: "bogus", next: cdataEnd + 3 };
	}
	const nextCh = html[pos + 1];
	if (!nextCh) return { kind: "literal", next: pos + 1 };
	if (nextCh === "!" || nextCh === "?") {
		const afterBogus = advanceBogusTag(html, pos);
		return afterBogus === -1 ? { kind: "eof" } : { kind: "bogus", next: afterBogus };
	}
	if (nextCh === "/") {
		if (!ASCII_ALPHA_RE.test(html[pos + 2] ?? "")) {
			const afterBogus = advanceBogusTag(html, pos);
			return afterBogus === -1 ? { kind: "eof" } : { kind: "bogus", next: afterBogus };
		}
	} else if (!ASCII_ALPHA_RE.test(nextCh)) {
		return { kind: "literal", next: pos + 1 };
	}
	const end = scanTagEnd(html, pos + 1);
	if (!end) return { kind: "eof" };
	return { kind: "tag", next: end.closeGt + 1, info: parseTagInfo(html.slice(pos + 1, end.closeGt), end.selfClosing) };
}

export function htmlToReadableText(html: string): string {
	const out: string[] = [];
	let i = 0;
	let skipTag: string | null = null;
	const skipStack: Array<"svg" | "template"> = [];

	while (i < html.length) {
		if (skipTag) {
			if (NESTABLE_SKIP_TAGS.has(skipTag)) {
				const nextLt = html.indexOf("<", i);
				if (nextLt === -1) break;
				const topTag = skipStack[skipStack.length - 1];
				const token = scanHtmlToken(html, nextLt, topTag === "svg");
				if (token.kind === "eof") break;
				if (token.kind === "tag" && token.info) {
					const { tagName, isClose, selfClosing } = token.info;
					if (!isClose) {
						if (Object.hasOwn(SKIP_CLOSE_PATTERNS, tagName)) {
							const afterRaw = skipRawText(html, token.next, tagName);
							if (afterRaw === -1) break;
							i = afterRaw;
							continue;
						}
						if (tagName === "svg" && !selfClosing) {
							skipStack.push("svg");
						} else if (tagName === "template") {
							skipStack.push("template");
						}
					} else if (tagName === "template") {
						const idx = skipStack.lastIndexOf("template");
						if (idx !== -1) skipStack.length = idx;
						if (skipStack.length === 0) {
							skipTag = null;
							out.push(" ");
						}
					} else if (tagName === "svg" && topTag === "svg") {
						skipStack.pop();
						if (skipStack.length === 0) {
							skipTag = null;
							out.push(" ");
						}
					}
				}
				i = token.next;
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
		const token = scanHtmlToken(html, i, false);
		if (token.kind === "eof") break;
		if (token.kind === "literal") {
			out.push("<");
			i = token.next;
			continue;
		}
		if (token.kind !== "tag") {
			out.push(" ");
			i = token.next;
			continue;
		}
		if (token.info) {
			const { tagName, isClose, selfClosing } = token.info;
			if (!isClose && TOP_LEVEL_SKIP_TAGS.has(tagName)) {
				skipTag = tagName;
			} else if (!isClose && tagName === "textarea") {
				const rawClose = findRawClose(html, token.next, "textarea");
				if (!rawClose) {
					out.push(" ", html.slice(token.next));
					break;
				}
				out.push(" ", html.slice(token.next, rawClose.start), " ");
				i = rawClose.end;
				continue;
			} else if (!isClose && NESTABLE_SKIP_TAGS.has(tagName) && !(tagName === "svg" && selfClosing)) {
				skipTag = tagName;
				skipStack.length = 0;
				skipStack.push(tagName as "svg" | "template");
			} else if (tagName === "br" || (isClose && BLOCK_HTML_TAGS.has(tagName))) {
				out.push("\n");
			} else {
				out.push(" ");
			}
		}
		i = token.next;
	}
	return out
		.join("")
		.replace(ENTITY_RE, decodeHtmlEntity)
		.replace(/[ \t]+/g, " ")
		.replace(/ ?\n ?/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}
