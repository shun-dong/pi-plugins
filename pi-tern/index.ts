/**
 * Local Pi 1.10 extension · assistant messages in Tern's flow surfaces.
 * /rich on|all|off     Automatic detection, all replies, or native Pi.
 * /rich images on|off  Allow or suppress Markdown and HTML image loading.
 * /rich                Current settings and terminal status.
 * /rich demo           Toggle a local sample.
 * Preferences persist in the "pi-tern" section of Pi's agent settings.json.
 * No new messages or model calls. Tern loads enabled image URLs itself.
 * Changing modes and closing the demo may cause Pi to reset terminal scrollback.
 */
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";

// 先排除代码块和行内代码。只识别已闭合的公式，避开转义符、金额和 shell 变量。
function hasRichContent(markdown: string, images: boolean): boolean {
    let fence = "", richFence = false, nonempty = false;
    const lines: string[] = [];
    for (const line of markdown.split(/\r?\n/)) {
        const token = line.replace(/^\s*(?:>\s*)*/, "").match(/^(\x60{3,}|~{3,})(.*)$/);
        if (fence) {
            if (token && token[1].startsWith(fence) && !token[2].trim()) {
                if (richFence && nonempty) return true;
                fence = "";
            } else if (line.trim()) nonempty = true;
        } else if (token) {
            fence = token[1];
            richFence = /^(?:math|tex|latex|svg|mermaid|tikz)(?:\s|$)/i.test(token[2].trim());
            nonempty = false;
            lines.push("");
        } else {
            lines.push(/^(?: {4}|\t)/.test(line) ? "" : line);
        }
    }
    const s = lines.join("\n")
        .replace(/(\x60+)[^\x60\n]*?\1/g, " ")
        .replace(/\\\\|\\\$/g, " ");
    if (images && /(?<!\\)!\[[^\n]*?\]|<img\b[^>]*\bsrc\s*=/i.test(s)) return true;
    if (/<(b|em|kbd|sub|sup|details|summary|table|ul|ol|h[1-6])\b[^>]*>[\s\S]+?<\/\1\s*>/i.test(s) ||
        /<(?:p|div)\s+[^>]*\balign\s*=/i.test(s)) return true;
    if (/\\\([^\n]+?\\\)|\\\[[\s\S]+?\\\]/.test(s)) return true;
    if (/\\begin\{((?:equation|align|aligned|gather|multline|cases|[pbBvV]?matrix|split|array)\*?)\}[\s\S]+?\\end\{\1\}/.test(s)) return true;
    if (/\$\$(?!\$)\s*[^$\s][^$]*?\$\$/.test(s)) return true;
    for (const match of s.matchAll(/(?<!\$)\$(?![\s$])([^$\n]+?)(?<!\s)\$(?![\d$])/g)) {
        if (/^\d+(?:[.,]\d+)?\s+[A-Za-z]/.test(match[1])) continue;
        const after = s.slice((match.index ?? 0) + match[0].length);
        if (/^[A-Z_][A-Z_0-9]*[:/.-]?$/.test(match[1]) && /^[A-Z_]/.test(after)) continue;
        return true;
    }
    return false;
}

// Tern resolves images against the pane's host filesystem. Only a Windows
// Tern (OSC 877) talking to Pi inside WSL needs POSIX paths translated.
// Keep relative references relative, and pass the host equivalent of Pi's cwd.
function hostPath(path: string, distro: string): string {
    if (!distro) return path;
    const posix = path.replace(/^file:\/\/(?=\/)/i, "").replace(/^~(?=\/)/, homedir());
    if (/^\/[a-z]:\//i.test(posix)) return posix.slice(1);
    const drive = /^\/mnt\/([a-z])(?=\/|$)/i.exec(posix);
    if (drive) return drive[1].toUpperCase() + ":" + (posix.slice(drive[0].length) || "/");
    if (posix.startsWith("/") && !posix.startsWith("//")) return "//wsl.localhost/" + distro + posix;
    return path;
}

function forDisplay(source: string, images: boolean, distro: string) {
    const clean = stripVTControlCharacters(source);
    if (images && !distro) return clean;
    if (!clean.includes("![") && !/<img\b/i.test(clean)) return clean;
    let fence = "";
    return clean.split("\n").map(line => {
        const mark = line.replace(/^\s*(?:>\s*)*/, "").match(/^(\x60{3,}|~{3,})(.*)$/);
        if (fence) {
            if (mark && mark[1].startsWith(fence) && !mark[2].trim()) fence = "";
            return line;
        }
        if (mark) { fence = mark[1]; return line; }
        // Keep literal inline code and the source in the model's context unchanged.
        return line.split(/((?:\x60+)[^\x60\n]*?\x60+)/g).map((part, n) => {
            if (n % 2) return part;
            if (!images) return part.replace(/!\[/g, "!\u200b[").replace(/<img\b/gi, "&lt;img");
            // Change only the destination prefix. Encoded spaces, optional titles,
            // parentheses and query strings are retained verbatim.
            const prefix = /(!\[(?:\\.|[^\]\\])*\]\(\s*<?|<img\b[^>]*?\bsrc\s*=\s*["']?|^\s{0,3}\[[^\]]+\]:\s*<?)((?:file:\/\/)?(?:\/mnt\/[a-z]\/|\/[a-z]:\/|\/(?!\/))|~\/)/gi;
            return part.replace(prefix, (_s, lead, path) => lead + hostPath(path, distro));
        }).join("");
    }).join("\n");
}

/*
 * TSP framing adapted from @oh-my-pi/pi-tui 19.8.6, packages/tui/src/native/apc.ts
 * https://github.com/can1357/oh-my-pi/blob/main/packages/tui/src/native/apc.ts
 * The wire constants are inlined. No Bun runtime or npm installation required.
 * ConPTY input, Pi session hooks and presentation are implemented below.
 *
 * MIT License
 * 
 * Copyright (c) 2025 Mario Zechner
 * Copyright (c) 2025-2026 Can Bölük
 * Copyright (c) 2026 Stencil Labs, Inc.
 * 
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 * 
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 * 
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
const TSP_APC_ID = "tsp";
type TspVerb = "q" | "o" | "f" | "x";
const APC_START = "\x1b_";
const ST = "\x1b\\";
const PREFIX = `${APC_START}${TSP_APC_ID};`;

/** A TSP message as it travels: verb, parameters and the still-encoded body. */
interface RawTspMessage {
	readonly verb: string;
	readonly params: Readonly<Record<string, string>>;
	readonly body: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
let nextChunkId = 0;

function isKeyByte(byte: number): boolean {
	return (
		(byte >= 0x30 && byte <= 0x39) ||
		(byte >= 0x41 && byte <= 0x5a) ||
		(byte >= 0x61 && byte <= 0x7a) ||
		byte === 0x5f
	);
}

function header(verb: string, params: Readonly<Record<string, string>> | undefined): string {
	let out = `${PREFIX}${verb};`;
	if (params) for (const key in params) out += `${key}=${params[key]};`;
	return out;
}

/**
 * Encode one message, chunked to `limit` body bytes. Parameter keys must be
 * `[A-Za-z0-9_]+` and values must not contain `;`.
 */
function encodeTsp(
	verb: TspVerb | "t",
	body: string,
	params?: Readonly<Record<string, string>>,
	limit = Number.POSITIVE_INFINITY,
): string {
	// Every UTF-16 unit is at most 3 UTF-8 bytes: short bodies skip the byte count.
	const size = body.length * 3 <= limit ? body.length : Buffer.byteLength(body);
	if (size <= limit) return `${header(verb, params)}${body}${ST}`;
	// For ASCII (including base64 blobs) byte offsets are string offsets. Slice
	// the original rather than encoding the whole body and decoding each chunk.
	const bytes = size === body.length ? undefined : encoder.encode(body);
	const byteAt = (at: number): number => (bytes ? bytes[at]! : body.charCodeAt(at));
	const id = (nextChunkId++).toString(36);
	const step = Math.max(1, Math.floor(limit));
	let out = "";
	let start = 0;
	let first = true;
	let checkedTo = 0;
	let lastSemicolon: number | undefined;
	while (start < size) {
		let end = size;
		if (size - start > step) {
			end = start + step;
			if (bytes) {
				while (end > start && (bytes[end]! & 0xc0) === 0x80) end--;
				if (end === start) {
					// The first code point alone exceeds the limit.
					end = start + step + 1;
					while (end < size && (bytes[end]! & 0xc0) === 0x80) end++;
				}
			}
			// Every suffix of one key run has the same `=value;` tail. Check it
			// once, even when the run spans many chunks or forces a long retreat.
			if (end >= checkedTo) {
				let keyEnd = end;
				while (keyEnd < size && isKeyByte(byteAt(keyEnd))) keyEnd++;
				const hasEquals = keyEnd > end && keyEnd < size && byteAt(keyEnd) === 0x3d;
				if (hasEquals && (lastSemicolon ??= bytes ? bytes.lastIndexOf(0x3b) : body.lastIndexOf(";")) > keyEnd) {
					while (end > start && isKeyByte(byteAt(end))) end--;
					if (bytes) while (end > start && (bytes[end]! & 0xc0) === 0x80) end--;
					if (end === start) end = keyEnd; // No cut fits: take the `=` boundary.
				} else {
					checkedTo = keyEnd;
				}
			}
		}
		const last = end >= size;
		const chunkParams: Record<string, string> = first && params ? { ...params, c: id } : { c: id };
		if (!last) chunkParams.m = "1";
		const chunk = bytes ? decoder.decode(bytes.subarray(start, end)) : body.slice(start, end);
		out += `${header(verb, chunkParams)}${chunk}${ST}`;
		first = false;
		start = end;
	}
	return out;
}

/** Encode `value` as a JSON-bodied message. */
function encodeTspJson(verb: TspVerb | "t", value: unknown, limit?: number): string {
	return encodeTsp(verb, stringifyTspJson(value), undefined, limit);
}

const SURROGATE_ESCAPE = /\\ud[89a-f][0-9a-f]{2}/g;

/**
 * `JSON.stringify` for the wire. JavaScript strings may hold lone UTF-16
 * surrogates, which `JSON.stringify` emits as `\udXXX` escapes; strict
 * decoders (Tern) reject those and drop the whole message. Well-formed pairs
 * are emitted raw, so every surrogate escape in the output is a lone one and
 * becomes U+FFFD.
 */
function stringifyTspJson(value: unknown): string {
	const json = JSON.stringify(value);
	const slash = json.indexOf("\\");
	if (slash < 0 || !json.includes("\\ud", slash)) return json;

	// Visit only surrogate candidates, not every escaped backslash in a code
	// block. An odd number of preceding backslashes makes this one literal.
	SURROGATE_ESCAPE.lastIndex = slash;
	let start = 0;
	let out = "";
	while (SURROGATE_ESCAPE.test(json)) {
		const at = SURROGATE_ESCAPE.lastIndex - 6;
		let first = at;
		while (json.charCodeAt(first - 1) === 0x5c) first--;
		if ((at - first) % 2 !== 0) continue;
		out += `${json.slice(start, at)}\\ufffd`;
		start = SURROGATE_ESCAPE.lastIndex;
	}
	return start === 0 ? json : out + json.slice(start);
}

const PARAM = /^([A-Za-z0-9_]+)=([^;]*);/;

/** Split the text after `tsp;` into verb, parameters and body. */
function splitTspPayload(payload: string): RawTspMessage | null {
	const semi = payload.indexOf(";");
	if (semi <= 0) return null;
	const verb = payload.slice(0, semi);
	let rest = payload.slice(semi + 1);
	const params: Record<string, string> = Object.create(null);
	for (;;) {
		const match = PARAM.exec(rest);
		if (!match) break;
		params[match[1]!] = match[2]!;
		rest = rest.slice(match[0].length);
	}
	return { verb, params, body: rest };
}

/** Joins chunked messages (`c=`/`m=1`) back into whole ones. */
class TspChunkReader {
	readonly #pending = new Map<string, { verb: string; params: Readonly<Record<string, string>>; parts: string[] }>();

	/** Feed one APC message; returns the whole message once its last chunk arrived, else null. */
	feed(message: RawTspMessage): RawTspMessage | null {
		const id = message.params.c;
		if (id === undefined) return message;
		let entry = this.#pending.get(id);
		if (!entry) {
			const { c: _c, m: _m, ...params } = message.params;
			entry = { verb: message.verb, params, parts: [] };
			this.#pending.set(id, entry);
		}
		entry.parts.push(message.body);
		if (message.params.m === "1") return null;
		this.#pending.delete(id);
		return { verb: entry.verb, params: entry.params, body: entry.parts.join("") };
	}

	/** Drop partial messages (a connection reset). */
	clear(): void {
		this.#pending.clear();
	}
}


const sample = [
    "### 凸函数的中点不等式",
    "",
    "<p><b>图中，M 是线段 AB 的中点。</b> 它在抛物线的顶点 O 正上方。</p>",
    "",
    "```svg",
    "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"520\" height=\"218\" viewBox=\"0 0 520 218\">",
    " <rect width=\"520\" height=\"218\" rx=\"14\" fill=\"#142439\"/>",
    " <g stroke=\"#2a4055\" stroke-width=\"1\" fill=\"none\">",
    "  <path d=\"M60 51H460 M60 81H460 M60 111H460 M60 141H460 M100 26V186 M180 26V186 M340 26V186 M420 26V186\"/>",
    " </g>",
    " <path d=\"M53 171H469l-6-4m6 4-6 4 M260 190V20l-4 6m4-6 4 6\" stroke=\"#72869d\" stroke-width=\"1.3\" fill=\"none\"/>",
    " <path d=\"M140 103.5Q260 238.5 380 103.5Z\" fill=\"#62dfca\" fill-opacity=\".1\"/>",
    " <path d=\"M86 29.08125Q260 312.91875 434 29.08125\" fill=\"none\" stroke=\"#5bdcc6\" stroke-width=\"3.2\"/>",
    " <path d=\"M140 103.5H380\" fill=\"none\" stroke=\"#ffc683\" stroke-width=\"2.5\"/>",
    " <path d=\"M260 103.5V171\" stroke=\"#dce6f2\" stroke-width=\"1.8\" stroke-dasharray=\"4 4\"/>",
    " <g fill=\"#ffc683\"><circle cx=\"140\" cy=\"103.5\" r=\"4.6\"/><circle cx=\"380\" cy=\"103.5\" r=\"4.6\"/><circle cx=\"260\" cy=\"103.5\" r=\"3.7\"/></g>",
    " <circle cx=\"260\" cy=\"171\" r=\"4.6\" fill=\"#5bdcc6\"/>",
    " <g font-family=\"sans-serif\" font-size=\"15\" fill=\"#f5f7fd\">",
    "  <text x=\"122\" y=\"119\">A</text><text x=\"389\" y=\"119\">B</text><text x=\"267\" y=\"94\">M</text><text x=\"267\" y=\"190\">O</text>",
    "  <text x=\"478\" y=\"175\">x</text><text x=\"271\" y=\"27\">y</text><text x=\"320\" y=\"49\" fill=\"#5bdcc6\">y = x²</text>",
    " </g>",
    "</svg>",
    "```",
    "",
    "对于 $f(x)=x^2$，只要 $a\\ne b$，弦的中点就高于曲线上对应的点。两者的高度差为",
    "",
    "$$\\frac{f(a)+f(b)}{2}-f\\!\\left(\\frac{a+b}{2}\\right)=\\frac{(a-b)^2}{4}>0.$$",
].join("\n");

type Mode = "on" | "all" | "off";
type Preference = { mode: Mode; images: boolean };
const defaults: Preference = { mode: "on", images: true };
const keyName = "pi-tern";
type Json = Record<string, unknown>;

function record(value: unknown): value is Json {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readSettings(path: string): Json {
    if (!existsSync(path)) return {};
    const data: unknown = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    if (!record(data) || (data[keyName] !== undefined && !record(data[keyName]))) {
        throw new Error("settings.json 或 pi-tern 不是 JSON 对象");
    }
    return data;
}

function asPreference(settings: Json): Preference {
    const p = settings[keyName] as Json | undefined;
    return {
        mode: p?.mode === "on" || p?.mode === "all" || p?.mode === "off" ? p.mode : defaults.mode,
        images: typeof p?.images === "boolean" ? p.images : defaults.images,
    };
}

// Pi 1.10 exposes getSettings() but no extension preference setter. Use the
// same settings.json.lock directory as Pi, re-read inside the lock, and only
// merge our own keys. A malformed or busy file is never replaced.
async function savePreference(delta: Partial<Preference>): Promise<Preference> {
    const base = getAgentDir();
    mkdirSync(base, { recursive: true, mode: 0o700 });
    const path = join(base, "settings.json");
    const lock = path + ".lock";
    for (let i = 0; ; ++i) {
        try {
            mkdirSync(lock, { mode: 0o700 });
            break;
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "EEXIST" || i >= 24) throw err;
            await new Promise(resolve => setTimeout(resolve, 25));
        }
    }
    try {
        const data = readSettings(path);
        const value = { ...asPreference(data), ...delta };
        data[keyName] = { ...(data[keyName] as Json | undefined), ...value };
        const target = existsSync(path) ? realpathSync(path) : path;
        const tmp = target + ".pi-tern-" + randomUUID();
        const mode = existsSync(target) ? statSync(target).mode & 0o777 : 0o600;
        try {
            writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode });
            renameSync(tmp, target);
        } finally {
            if (existsSync(tmp)) unlinkSync(tmp);
        }
        return value;
    } finally {
        rmdirSync(lock);
    }
}

const NAME = "tern-assistant-messages";

// A flow surface is one terminal row even if the document is many pixels tall.
// Opening it moves the cursor down. Restore it before Pi sends its own CRLF.
function flow(text: string, cap: number, images: boolean, distro: string, cwd: string): string {
    const id = "pi-msg-" + randomUUID();
    const main = { id: "main", k: "col", c: [
        { id: "body", k: "md", p: { text: forDisplay(text, images, distro), cwd: hostPath(cwd, distro), run: false } },
    ] };
    return "\r\x1b[2K" +
        encodeTspJson("o", { id, mode: "flow", listen: false }) +
        encodeTspJson("f", { sf: id, s: 1, ops: [["add", "main", id, null, main]] }, cap) +
        encodeTspJson("x", { id, keep: true }) + "\x1b[1A\r";
}

export default function messages(pi: ExtensionAPI) {
    let { mode, images } = defaults;
    let distro = "";
    let ui: TUI | undefined;
    let cap = 0;
    let attached: TUI["terminal"] | undefined;
    let demo = false;
    let pending = false;
    let info = "等待 Tern 握手";
    let dispose: (() => void) | undefined;
    let probe: (() => void) | undefined;

    // The transformer runs before Markdown parsing. Route a single short token
    // through Pi, then expand it on this terminal after layout. The document,
    // with its original Markdown punctuation, never passes through a second lexer.
    const prefix = "TR" + randomUUID().replaceAll("-", "").slice(0, 12);
    const pattern = new RegExp(" *" + prefix + "([0-9a-z]+)Q *", "g");
    const ids = new Map<string, string>();
    const texts = new Map<string, string>();
    let serial = 0;
    function token(md: string): string {
        let key = ids.get(md);
        if (!key) {
            key = (++serial).toString(36);
            ids.set(md, key);
            texts.set(key, md);
        }
        return prefix + key + "Q";
    }
    function ready() {
        return cap > 0 && ui?.mode === "regular" && ui.terminal === attached;
    }
    function redraw(force = false) {
        ui?.invalidate();
        ui?.requestRender(force);
    }
    function hideDemo() {
        if (demo) { demo = false; if (ready()) ui?.requestRender(true); }
    }
    function status() {
        if (!ui) return "请在 Tern 的交互式 Pi 中使用。";
        if (ui.mode !== "regular") return "当前是全屏模式。用 pi --tui-mode regular 启动以启用消息内嵌。";
        if (!cap) return info;
        if (!ready()) return "终端已切换，请使用 /reload 重新载入扩展。";
        return mode === "all" ? "全部助手正文使用 Tern 排版。" :
            mode === "off" ? "已切回 Pi 原生显示。/rich on 可恢复自动识别。" :
            (images ? "公式、图表、图片和部分 HTML 自动排版。" : "公式、图表和部分 HTML 自动排版。图片已关闭。");
    }

    pi.registerMarkdownTransformer((md, ctx) => {
        if (!ready() || mode === "off" || ctx.messageType !== "assistant" ||
            ctx.isStreaming || ctx.availableWidth < 24 || !md.trim()) return md;
        if (mode === "on" && !hasRichContent(md, images)) return md;
        return token(md);
    }, { messageTypes: ["assistant"] });

    function mount(ctx: ExtensionContext) {
        dispose?.();
        if (!ctx.hasUI || !process.stdout.isTTY || !process.stdin.isTTY) return;
        try {
            ({ mode, images } = asPreference(readSettings(join(getAgentDir(), "settings.json"))));
        } catch {
            mode = "off";
            images = false;
            ctx.ui.notify("无法读取 pi-tern 设置，本次保留 Pi 原样显示。", "warning");
        }
        ctx.ui.setWidget(NAME, tui => {
            ui = tui;
            const terminal = tui.terminal;
            let previous = terminal.write;
            let stopInput: (() => void) | undefined;
            let timeout: ReturnType<typeof setTimeout> | undefined;
            let active = true;

            // Never modify stdout globally. Translate only this session's
            // unguessable placeholders, never escape codes supplied by the model.
            function write(chunk: string) {
                if (active && cap && chunk.includes(prefix)) {
                    chunk = chunk.replace(pattern, (match, key: string) => {
                        const text = texts.get(key);
                        return text === undefined ? match : flow(text, cap, images, distro, ctx.cwd || process.cwd());
                    });
                }
                return previous.call(terminal, chunk);
            }
            function stop() {
                clearTimeout(timeout);
                stopInput?.();
                stopInput = undefined;
                pending = false;
            }
            function check() {
                if (!active || pending || cap || tui.mode !== "regular") return;
                const env = process.env;
                if (env.TERN_TSP === "0" || env.TMUX || env.STY || env.ZELLIJ || env.TERM === "dumb") {
                    info = "请在 Tern 中直接运行 Pi，并启用 Native program surfaces。";
                    return;
                }
                pending = true;
                info = "等待 Tern 握手";
                const reader = new TspChunkReader();
                stopInput = ctx.ui.onTerminalInput(data => {
                    // Windows ConPTY wraps replies in OSC 877. Native PTYs use APC.
                    const m = /^\x1b(?:_|\]877;)tsp;(r;[\s\S]*?)(?:\x1b\\|\x07)$/.exec(data);
                    if (!m) return;
                    try {
                        const part = splitTspPayload(m[1]);
                        if (!part) return;
                        const msg = reader.feed(part);
                        if (!msg) return { consume: true };
                        const r = JSON.parse(msg.body);
                        if (r?.r !== "hello") return;
                        stop();
                        const max = Number(r.apc ?? 65536);
                        if (r.v === 1 && r.features?.includes("flow") && r.kinds?.includes("md") &&
                            Number.isSafeInteger(max) && max >= 2048) {
                            const name = env.WSL_DISTRO_NAME;
                            distro = data.startsWith("\x1b]877;") && process.platform === "linux" &&
                                name && /^[\w.-]+$/.test(name) ? name : "";
                            previous = terminal.write;
                            terminal.write = write;
                            attached = terminal;
                            cap = Math.min(max, 65536);
                            redraw();
                        } else info = "终端未提供 Tern flow 和 Markdown，保留 Pi 默认显示。";
                    } catch {
                        stop();
                        info = "握手失败，保留 Pi 默认显示。";
                    }
                    return { consume: true };
                });
                timeout = setTimeout(() => {
                    stop();
                    info = "未检测到 Tern，保留 Pi 默认显示。检查 Native program surfaces 后可用 /rich on 重试。";
                }, 1500);
                process.stdout.write(encodeTspJson("q", { q:"hello", v:[1], app:"pi" }));
            }
            function release() {
                if (!active) return;
                active = false;
                stop();
                if (terminal.write === write) terminal.write = previous;
                ids.clear(); texts.clear();
                cap = 0; demo = false; ui = undefined; attached = undefined;
                dispose = undefined; probe = undefined;
            }
            dispose = release;
            probe = check;
            return {
                render(width) {
                    return demo && active && width >= 24 && ready() ? [token(sample)] : [];
                },
                invalidate() {},
                dispose: release
            };
        });
        probe?.();
    }
    pi.on("session_start", (_event, ctx) => mount(ctx));
    pi.on("session_shutdown", () => dispose?.());
    pi.on("agent_start", hideDemo);
    pi.on("session_tree", hideDemo);
    pi.registerCommand("rich", {
        description: "Tern 排版。on 自动，all 全部，off 原样，images on/off 图片，demo 示例。自动保存选择。",
        async handler(raw, ctx) {
            const arg = raw.trim().toLowerCase().replace(/\s+/g, " ");
            const img = /^(?:image|images) (on|off)$/.exec(arg);
            if (arg === "on" || arg === "off" || arg === "all" || img) {
                let next: Preference;
                try {
                    next = await savePreference(img ? { images: img[1] === "on" } : { mode: arg as Mode });
                } catch (error) {
                    const reason = (error as NodeJS.ErrnoException).code;
                    ctx.ui.notify("未保存，已保留原来的选项。请检查 Pi 的 settings.json" +
                        (reason === "EEXIST" ? " 是否正在写入。" : " 是否可写且为有效 JSON。"), "error");
                    return;
                }
                const changed = mode !== next.mode || images !== next.images || demo;
                ({ mode, images } = next);
                demo = false;
                if (mode !== "off") probe?.();
                if (changed && ready()) redraw(true);
            } else if (arg === "demo" && ui && ready()) {
                demo = !demo;
                ui.requestRender(!demo);
                return;
            } else if (arg && !["demo", "status", "images", "image"].includes(arg)) {
                ctx.ui.notify("用法  /rich [on|all|off|images on|images off|demo]", "info");
                return;
            }
            ctx.ui.notify("pi-tern  ·  模式 " + mode + "  ·  图片 " + (images ? "on" : "off") +
                "\n" + status(), "info");
        },
    });
}

