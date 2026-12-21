/**
 * cheerio 辅助工具：源码开标签定位（HtmlSourceIndex 单遍索引，跳过注释与 raw-text 区间）、
 * 可访问名称近似计算、CSS 选择器生成与 URL 解析。
 */

import type { CheerioAPI } from 'cheerio';
import type { AnyNode, Element } from 'domhandler';

export interface HtmlDoc {
    $: CheerioAPI;
    html: string;
}

export interface RawTag {
    tag: string;
    index: number;
    line: number;
}

export function isElement(node: AnyNode | null | undefined): node is Element {
    return !!node && node.type === 'tag';
}

/** 源码扫描时跳过的 raw-text / RCDATA 标签：其中的 `<tag` 只是文本，不能计入标签偏移索引。 */
const RAWTEXT_TAGS = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'plaintext']);

/** 在源码中从 `from` 开始寻找当前标签的结束 `>`，跳过引号内的 `>`；找不到返回 -1。 */
function findTagEnd(html: string, from: number): number {
    let quote: string | null = null;
    for (let i = from; i < html.length; i += 1) {
        const ch = html[i];
        if (quote) {
            if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
            quote = ch;
        } else if (ch === '>') {
            return i;
        }
    }
    return -1;
}

/** 解码源码属性里常见的 HTML 实体，便于与 parse5 解析后的 DOM attribs 对齐比较。 */
function decodeSourceAttributeValue(value: string): string {
    return value.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|quot|apos|lt|gt));/gi, (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
        if (hex) return String.fromCodePoint(Number.parseInt(hex, 16));
        if (dec) return String.fromCodePoint(Number.parseInt(dec, 10));
        switch ((named ?? '').toLowerCase()) {
            case 'amp':
                return '&';
            case 'quot':
                return '"';
            case 'apos':
                return "'";
            case 'lt':
                return '<';
            case 'gt':
                return '>';
            default:
                return match;
        }
    });
}

/**
 * 从源码开标签片段中解析属性名 → 值（小写属性名、去引号、解码常见实体）。
 * 仅用于 describeViolation 的源码/DOM 一致性校验，不追求完整 HTML 词法；解析失败返回 null。
 */
export function sourceOpenTagAttributes(tag: string): Record<string, string> | null {
    const open = /^<([A-Za-z][A-Za-z0-9:-]*)([\s\S]*)>$/.exec(tag);
    if (!open) return null;
    const body = open[2];
    const attrs: Record<string, string> = {};
    let i = 0;
    while (i < body.length) {
        while (i < body.length && /\s/.test(body[i])) i += 1;
        if (i >= body.length) break;
        if (body[i] === '/') {
            i += 1;
            continue;
        }
        const nameStart = i;
        while (i < body.length && !/[\s=/>]/.test(body[i])) i += 1;
        if (i === nameStart) {
            i += 1;
            continue;
        }
        const name = body.slice(nameStart, i).toLowerCase();
        while (i < body.length && /\s/.test(body[i])) i += 1;
        let value = '';
        if (body[i] === '=') {
            i += 1;
            while (i < body.length && /\s/.test(body[i])) i += 1;
            const quote = body[i];
            if (quote === '"' || quote === "'") {
                i += 1;
                const start = i;
                while (i < body.length && body[i] !== quote) i += 1;
                value = body.slice(start, i);
                if (i < body.length) i += 1;
            } else {
                const start = i;
                while (i < body.length && !/[\s>]/.test(body[i])) i += 1;
                value = body.slice(start, i);
            }
        }
        if (!(name in attrs)) attrs[name] = decodeSourceAttributeValue(value);
    }
    return attrs;
}

/**
 * HTML 源码开标签单遍索引。
 *
 * cheerio/parse5 节点不带源码位置，旧实现每次定位都对全文做一次正则扫描（每条违规 O(n)，整体 O(n²)）。
 * 这里一次性扫描源码，跳过 HTML 注释、声明以及 script/style/textarea 等 raw-text 区间，记录每个开标签的
 * 字节偏移与 1 起始行号；之后按「标签名 + DOM 序数」定位为 O(1)。
 */
export class HtmlSourceIndex {
    private readonly locations = new Map<string, Array<{ index: number; line: number }>>();

    constructor(private readonly html: string) {
        this.scan();
    }

    /** 单遍扫描源码并建立 `<tagName> → [{index,line}]` 索引；注释/raw-text 内的伪标签会被跳过。 */
    private scan(): void {
        const html = this.html;
        const length = html.length;
        let i = 0;
        let line = 1;
        let countedUpTo = 0;
        // 进入 <svg>/<math> 外来内容后，同名的 <title> 等按普通标记解析，不能按 HTML raw-text 跳过。
        let foreignDepth = 0;
        const advanceLineTo = (position: number): void => {
            for (let k = countedUpTo; k < position; k += 1) {
                if (html.charCodeAt(k) === 10) line += 1;
            }
            countedUpTo = position;
        };
        while (i < length) {
            const lt = html.indexOf('<', i);
            if (lt < 0) break;
            if (html.startsWith('<!--', lt)) {
                const end = html.indexOf('-->', lt + 4);
                i = end < 0 ? length : end + 3;
                continue;
            }
            if (html.startsWith('<!', lt) || html.startsWith('<?', lt)) {
                const end = html.indexOf('>', lt + 2);
                i = end < 0 ? length : end + 1;
                continue;
            }
            const next = html[lt + 1];
            if (next === '/') {
                let closeEnd = lt + 2;
                while (closeEnd < length && /[A-Za-z0-9:-]/.test(html[closeEnd])) closeEnd += 1;
                const closeName = html.slice(lt + 2, closeEnd).toLowerCase();
                if (closeName === 'svg' || closeName === 'math') foreignDepth = Math.max(0, foreignDepth - 1);
                const end = findTagEnd(html, lt + 2);
                i = end < 0 ? length : end + 1;
                continue;
            }
            if (!next || !/[A-Za-z]/.test(next)) {
                i = lt + 1;
                continue;
            }
            let nameEnd = lt + 1;
            while (nameEnd < length && /[A-Za-z0-9:-]/.test(html[nameEnd])) nameEnd += 1;
            const afterName = html[nameEnd];
            if (afterName !== undefined && !/[\s/>]/.test(afterName)) {
                i = lt + 1;
                continue;
            }
            const tagName = html.slice(lt + 1, nameEnd).toLowerCase();
            const end = findTagEnd(html, nameEnd);
            advanceLineTo(lt);
            let list = this.locations.get(tagName);
            if (!list) {
                list = [];
                this.locations.set(tagName, list);
            }
            list.push({ index: lt, line });
            if (end < 0) {
                i = length;
                continue;
            }
            const openEnd = end + 1;
            const selfClosing = html[end - 1] === '/';
            if ((tagName === 'svg' || tagName === 'math') && !selfClosing) {
                foreignDepth += 1;
            }
            if (foreignDepth === 0 && RAWTEXT_TAGS.has(tagName)) {
                const closeRe = new RegExp(`</${tagName}(?=[\\s/>])`, 'ig');
                closeRe.lastIndex = openEnd;
                const closing = closeRe.exec(html);
                if (!closing) {
                    i = length;
                    continue;
                }
                const closeEnd = findTagEnd(html, closing.index + 1);
                i = closeEnd < 0 ? length : closeEnd + 1;
            } else {
                i = openEnd;
            }
        }
    }

    /** 取指定标签第 nth 个（0 起始，按 DOM 顺序）开标签的源码片段、字节偏移与行号；缺失返回 null。 */
    locate(tagName: string, nth: number): RawTag | null {
        if (nth < 0) return null;
        const entry = this.locations.get(tagName.toLowerCase())?.[nth];
        if (!entry) return null;
        const end = findTagEnd(this.html, entry.index + 1);
        if (end < 0) return null;
        return { tag: this.html.slice(entry.index, end + 1), index: entry.index, line: entry.line };
    }
}

/** 兼容旧调用：按标签名与序数定位开标签（内部会构建一次单遍索引，不再是 O(n) 全文正则）。 */
export function rawOpenTag(html: string, tagName: string, nth: number): RawTag | null {
    return new HtmlSourceIndex(html).locate(tagName, nth);
}

function escapeAttr(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

/** Rebuild an opening tag from the element's attributes, applying overrides (null deletes the attribute). */
export function buildOpenTag(el: Element, overrides: Record<string, string | null> = {}): string {
    const attrs: Record<string, string> = { ...el.attribs };
    for (const [key, value] of Object.entries(overrides)) {
        if (value === null) delete attrs[key];
        else attrs[key] = value;
    }
    const parts = Object.entries(attrs).map(([key, value]) => (value === '' ? key : `${key}="${escapeAttr(value)}"`));
    return `<${el.tagName}${parts.length ? ` ${parts.join(' ')}` : ''}>`;
}

export function buildOpenTagFromParts(tagName: string, attrs: Record<string, string>): string {
    const parts = Object.entries(attrs).map(([key, value]) => (value === '' ? key : `${key}="${escapeAttr(value)}"`));
    return `<${tagName}${parts.length ? ` ${parts.join(' ')}` : ''}>`;
}

export function outerSnippet($: CheerioAPI, el: Element, max = 160): string {
    const text = $.html(el) ?? '';
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Best-effort CSS selector for an element (id > unique-ish structural path). */
export function cssSelector(el: Element): string {
    const id = el.attribs['id'];
    if (id && /^[A-Za-z][\w-]*$/.test(id)) return `#${id}`;
    const parts: string[] = [];
    let current: Element | null = el;
    let depth = 0;
    while (current && current.type === 'tag' && depth < 5) {
        let part = current.tagName;
        const currentId = current.attribs['id'];
        if (currentId && /^[A-Za-z][\w-]*$/.test(currentId)) {
            parts.unshift(`#${currentId}`);
            break;
        }
        const classes = (current.attribs['class'] ?? '').split(/\s+/).filter((c) => /^[A-Za-z_][\w-]*$/.test(c));
        if (classes.length && depth === 0) part += `.${classes[0]}`;
        const parent: AnyNode | null = current.parent;
        if (isElement(parent)) {
            const siblings = parent.children.filter((c) => isElement(c) && c.tagName === current!.tagName);
            if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(current) + 1})`;
        }
        parts.unshift(part);
        current = isElement(parent) ? parent : null;
        depth += 1;
    }
    return parts.join(' > ');
}

export function textOf($: CheerioAPI, el: Element): string {
    return $(el).text().replace(/\s+/g, ' ').trim();
}

/** Accessible-name approximation per the HTML-AAM "name from content" rules (static, no layout). */
export function accessibleName($: CheerioAPI, el: Element): string | null {
    const ariaLabel = el.attribs['aria-label'];
    if (ariaLabel && ariaLabel.trim()) return ariaLabel.trim();
    const labelledBy = el.attribs['aria-labelledby'];
    if (labelledBy) {
        const joined = labelledBy
            .split(/\s+/)
            .filter((id) => safeIdSelector(id))
            .map((id) => ($(`#${id}`).first().text() ?? ''))
            .filter(Boolean)
            .join(' ')
            .trim();
        if (joined) return joined;
    }
    const type = (el.attribs['type'] ?? '').toLowerCase();
    if (el.tagName === 'input' && ['submit', 'button', 'reset'].includes(type)) {
        const value = el.attribs['value'];
        if (value && value.trim()) return value.trim();
        return type === 'submit' ? 'Submit' : type === 'reset' ? 'Reset' : null;
    }
    const own = textOf($, el);
    if (own) return own;
    const imageAlt = $(el).find('img[alt]').map((_i, img) => (img as Element).attribs['alt']?.trim() ?? '').get().filter(Boolean).join(' ');
    if (imageAlt) return imageAlt;
    const svgLabel = $(el).find('svg[aria-label], svg[title]').map((_i, svg) => (svg as Element).attribs['aria-label'] ?? '').get().filter(Boolean).join(' ');
    if (svgLabel) return svgLabel;
    const title = el.attribs['title'];
    if (title && title.trim()) return title.trim();
    return null;
}

export function resolveUrl(href: string, base: string): string | null {
    try {
        return new URL(href, base).href;
    } catch {
        return null;
    }
}

export function isExternal(href: string, base: string): boolean {
    try {
        return new URL(href, base).origin !== new URL(base).origin;
    } catch {
        return false;
    }
}

export function escapeHtml(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Only plain ids are safe inside a `$()` selector; anything else is skipped rather than escaped. */
export function safeIdSelector(id: string): string | null {
    return /^[A-Za-z][\w-]*$/.test(id) ? id : null;
}

export function elementById($: CheerioAPI, id: string): Element | null {
    const safe = safeIdSelector(id);
    if (!safe) return null;
    const node = $(`#${safe}`).get(0);
    return isElement(node) ? node : null;
}
