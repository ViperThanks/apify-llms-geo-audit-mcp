/**
 * cheerio helpers: raw opening-tag extraction with line numbers (cheerio 1.x nodes carry no source
 * position, so we locate the n-th occurrence of a tag in the original source), accessible-name
 * computation, CSS selector building and URL resolution.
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

export function nthOfTag($: CheerioAPI, el: Element): number {
    const all = $(el.tagName);
    for (let i = 0; i < all.length; i += 1) {
        if (all[i] === el) return i;
    }
    return -1;
}

function countNewlines(text: string, upTo: number): number {
    let lines = 1;
    for (let i = 0; i < upTo && i < text.length; i += 1) {
        if (text.charCodeAt(i) === 10) lines += 1;
    }
    return lines;
}

/** Locate the n-th `<tag ...>` opening tag in the raw source and return it with its 1-based line number. */
export function rawOpenTag(html: string, tagName: string, nth: number): RawTag | null {
    if (nth < 0) return null;
    const re = new RegExp(`<${tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=[\\s/>])`, 'gi');
    let match: RegExpExecArray | null;
    let index = -1;
    let seen = -1;
    re.lastIndex = 0;
    while ((match = re.exec(html)) !== null) {
        seen += 1;
        if (seen === nth) {
            index = match.index;
            break;
        }
    }
    if (index < 0) return null;
    let quote: string | null = null;
    let end = -1;
    for (let i = index; i < html.length; i += 1) {
        const ch = html[i];
        if (quote) {
            if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
            quote = ch;
        } else if (ch === '>') {
            end = i;
            break;
        }
    }
    if (end < 0) return null;
    return { tag: html.slice(index, end + 1), index, line: countNewlines(html, index) };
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
