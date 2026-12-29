/**
 * HTML5-aware readability extraction for Pi's `web_fetch` tool.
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
const FOREIGN_ROOT_TAGS = new Set(["svg", "math"]);
const SVG_INTEGRATION_TAGS = new Set(["foreignobject", "desc", "title"]);
const MATH_TEXT_INTEGRATION_TAGS = new Set(["mi", "mo", "mn", "ms", "mtext"]);
const MATH_TEXT_FOREIGN_CHILDREN = new Set(["mglyph", "malignmark"]);
const HTML_VOID_TAGS = new Set([
	"area",
	"base",
	"br",
	"col",
	"embed",
	"hr",
	"img",
	"input",
	"link",
	"meta",
	"param",
	"source",
	"track",
	"wbr",
]);
// HTML5 §13.2.6.5 foreign-content start tags that break out to HTML mode.
const FOREIGN_BREAKOUT_TAGS = new Set([
	"b",
	"big",
	"blockquote",
	"body",
	"br",
	"center",
	"code",
	"dd",
	"div",
	"dl",
	"dt",
	"em",
	"embed",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"head",
	"hr",
	"i",
	"img",
	"li",
	"listing",
	"menu",
	"meta",
	"nobr",
	"ol",
	"p",
	"pre",
	"ruby",
	"s",
	"small",
	"span",
	"strong",
	"strike",
	"sub",
	"sup",
	"table",
	"tt",
	"u",
	"ul",
	"var",
]);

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
	rawTag: string;
}

type HtmlToken =
	| { kind: "eof" }
	| { kind: "comment" | "bogus" | "literal"; next: number }
	| { kind: "tag"; next: number; info: TagInfo | null };

interface SkipFrame {
	tag: string;
	mode: "html" | "integration" | "foreign";
	ns?: "svg" | "math";
}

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

function extractTagAttrs(rawTag: string): Map<string, string> {
	const attrs = new Map<string, string>();
	const nameEnd = rawTag.search(HTML_WS_OR_SLASH_RE);
	if (nameEnd === -1) return attrs;
	let i = nameEnd;
	const commit = (name: string, value: string) => {
		const key = asciiLower(name);
		if (key && !attrs.has(key)) attrs.set(key, value);
	};
	while (i < rawTag.length) {
		while (i < rawTag.length && (isHtmlWhitespace(rawTag[i]!) || rawTag[i] === "/")) i++;
		if (i >= rawTag.length) break;
		const attrStart = i;
		while (i < rawTag.length && !isHtmlWhitespace(rawTag[i]!) && rawTag[i] !== "/" && rawTag[i] !== "=") i++;
		if (i === attrStart && rawTag[i] === "=") {
			while (i < rawTag.length && !isHtmlWhitespace(rawTag[i]!) && rawTag[i] !== "/") i++;
			commit(rawTag.slice(attrStart, i), "");
			continue;
		}
		const name = rawTag.slice(attrStart, i);
		while (i < rawTag.length && isHtmlWhitespace(rawTag[i]!)) i++;
		if (rawTag[i] !== "=") {
			commit(name, "");
			continue;
		}
		i++;
		while (i < rawTag.length && isHtmlWhitespace(rawTag[i]!)) i++;
		const q = rawTag[i];
		if (q === '"' || q === "'") {
			const valStart = ++i;
			while (i < rawTag.length && rawTag[i] !== q) i++;
			commit(name, rawTag.slice(valStart, i));
			if (i < rawTag.length) i++;
		} else {
			const valStart = i;
			while (i < rawTag.length && !isHtmlWhitespace(rawTag[i]!)) i++;
			commit(name, rawTag.slice(valStart, i));
		}
	}
	return attrs;
}

function isFontBreakout(rawTag: string): boolean {
	const attrs = extractTagAttrs(rawTag);
	return attrs.has("color") || attrs.has("face") || attrs.has("size");
}

function isMathHtmlAnnotation(rawTag: string): boolean {
	const enc = asciiLower(extractTagAttrs(rawTag).get("encoding") ?? "");
	return enc === "text/html" || enc === "application/xhtml+xml";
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
			rawTag,
		};
	}
	if (rawTag.length === 0 || !ASCII_ALPHA_RE.test(rawTag[0]!)) return null;
	const nameEnd = rawTag.search(HTML_WS_OR_SLASH_RE);
	return {
		tagName: asciiLower(nameEnd === -1 ? rawTag : rawTag.slice(0, nameEnd)),
		isClose: false,
		selfClosing,
		rawTag,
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

function isBarrierFrame(frame: SkipFrame): boolean {
	return frame.tag === "template" || frame.mode === "integration";
}

export function htmlToReadableText(html: string): string {
	const out: string[] = [];
	let i = 0;
	let skipTag: string | null = null;
	const skipStack: SkipFrame[] = [];
	const scopeCounts: Array<Map<string, number>> = [new Map()];
	let templateCount = 0;

	const pushFrame = (frame: SkipFrame) => {
		const cur = scopeCounts[scopeCounts.length - 1]!;
		cur.set(frame.tag, (cur.get(frame.tag) ?? 0) + 1);
		skipStack.push(frame);
		if (frame.tag === "template") templateCount++;
		if (isBarrierFrame(frame)) scopeCounts.push(new Map());
	};

	const popFrame = (): SkipFrame | undefined => {
		const frame = skipStack.pop();
		if (!frame) return undefined;
		if (isBarrierFrame(frame)) scopeCounts.pop();
		if (frame.tag === "template") templateCount--;
		const cur = scopeCounts[scopeCounts.length - 1]!;
		const next = (cur.get(frame.tag) ?? 0) - 1;
		if (next > 0) cur.set(frame.tag, next);
		else cur.delete(frame.tag);
		return frame;
	};

	const resetSkipStack = (root: SkipFrame) => {
		skipStack.length = 0;
		scopeCounts.length = 0;
		scopeCounts.push(new Map());
		templateCount = 0;
		pushFrame(root);
	};

	// Amortized O(1) lookup via per-barrier tag counts prevents O(N^2) scans on unmatched close tags.
	const popMatching = (tagName: string) => {
		if (skipStack.length === 0) return;
		if (tagName === "template") {
			if (templateCount === 0) return;
			while (skipStack.length > 0) {
				if (popFrame()?.tag === "template") return;
			}
			return;
		}
		const top = skipStack[skipStack.length - 1]!;
		if (top.tag === "template") return;
		const lookupScope =
			top.mode === "integration" ? scopeCounts[scopeCounts.length - 2]! : scopeCounts[scopeCounts.length - 1]!;
		if (!lookupScope.has(tagName)) return;
		while (skipStack.length > 0) {
			if (popFrame()?.tag === tagName) return;
		}
	};

	while (i < html.length) {
		if (skipTag) {
			if (NESTABLE_SKIP_TAGS.has(skipTag)) {
				const nextLt = html.indexOf("<", i);
				if (nextLt === -1) break;
				const top = skipStack[skipStack.length - 1];
				const topMode = top?.mode ?? "html";
				const token = scanHtmlToken(html, nextLt, topMode !== "html");
				if (token.kind === "eof") break;
				if (token.kind === "tag" && token.info) {
					const { tagName, isClose, selfClosing, rawTag } = token.info;
					if (isClose && topMode !== "html" && (tagName === "p" || tagName === "br")) {
						popFrame();
						while (skipStack.length > 0 && skipStack[skipStack.length - 1]!.mode === "foreign") {
							popFrame();
						}
						if (skipStack.length === 0) {
							skipTag = null;
							out.push(" ");
							i = nextLt;
							continue;
						}
						i = token.next;
						continue;
					}
					if (
						!isClose &&
						topMode === "foreign" &&
						(FOREIGN_BREAKOUT_TAGS.has(tagName) || (tagName === "font" && isFontBreakout(rawTag)))
					) {
						while (skipStack.length > 0 && skipStack[skipStack.length - 1]!.mode === "foreign") {
							popFrame();
						}
						if (skipStack.length === 0) {
							skipTag = null;
							out.push(" ");
							i = nextLt;
							continue;
						}
					}
					const active = skipStack[skipStack.length - 1];
					const activeMode = active?.mode ?? "html";
					if (!isClose) {
						if (activeMode !== "foreign") {
							if (
								activeMode === "integration" &&
								active?.ns === "math" &&
								MATH_TEXT_INTEGRATION_TAGS.has(active.tag) &&
								MATH_TEXT_FOREIGN_CHILDREN.has(tagName)
							) {
								if (!selfClosing) pushFrame({ tag: tagName, mode: "foreign", ns: "math" });
							} else if (Object.hasOwn(SKIP_CLOSE_PATTERNS, tagName)) {
								const afterRaw = skipRawText(html, token.next, tagName);
								if (afterRaw === -1) break;
								i = afterRaw;
								continue;
							} else if (FOREIGN_ROOT_TAGS.has(tagName)) {
								if (!selfClosing) pushFrame({ tag: tagName, mode: "foreign", ns: tagName as "svg" | "math" });
							} else if (tagName === "template") {
								pushFrame({ tag: "template", mode: "html" });
							} else if (!HTML_VOID_TAGS.has(tagName)) {
								pushFrame({ tag: tagName, mode: "html" });
							}
						} else if (!selfClosing) {
							if (FOREIGN_ROOT_TAGS.has(tagName)) {
								pushFrame({ tag: tagName, mode: "foreign", ns: tagName as "svg" | "math" });
							} else if (active?.ns === "svg" && SVG_INTEGRATION_TAGS.has(tagName)) {
								pushFrame({ tag: tagName, mode: "integration", ns: "svg" });
							} else if (
								active?.ns === "math" &&
								(MATH_TEXT_INTEGRATION_TAGS.has(tagName) ||
									(tagName === "annotation-xml" && isMathHtmlAnnotation(rawTag)))
							) {
								pushFrame({ tag: tagName, mode: "integration", ns: "math" });
							}
						}
					} else {
						popMatching(tagName);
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
				resetSkipStack({
					tag: tagName,
					mode: tagName === "svg" ? "foreign" : "html",
					...(tagName === "svg" ? { ns: "svg" } : {}),
				});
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
