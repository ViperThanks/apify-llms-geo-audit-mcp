/**
 * 15 deterministic WCAG 2.2 AA static HTML rules. Each rule maps to exact Success Criteria, returns raw
 * violations (element + copy-paste patch) and is exercised by a positive and a negative test.
 */

import type { CheerioAPI } from 'cheerio';
import type { Element } from 'domhandler';
import { accessibleName, buildOpenTag, elementById, isElement, textOf } from '../util/html.js';
import { collapseWhitespace, truncate } from '../util/text.js';

export type Impact = 'critical' | 'serious' | 'moderate';

export interface WcagRule {
    id: string;
    name: string;
    criterion: string;
    criterionTitle: string;
    level: 'A' | 'AA';
    impact: Impact;
    description: string;
    run: (ctx: WcagContext) => RawViolation[];
}

export interface WcagContext {
    $: CheerioAPI;
    html: string;
}

export interface RawViolation {
    message: string;
    element: Element;
    patch: { after: string; note: string };
}

export const IMPACT_WEIGHT: Record<Impact, number> = { critical: 20, serious: 10, moderate: 4 };
export const IMPACT_ORDER: Record<Impact, number> = { critical: 0, serious: 1, moderate: 2 };

const LANG_RE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const FILENAME_ALT_RE = /\.(jpe?g|png|gif|webp|svg|bmp|tiff?)$/i;
const GENERIC_IMG_ALT_RE = /^(img|image|dsc|dcim|photo|pic|picture|screenshot|screen shot)[-_ ]?\d*$/i;
const PLACEHOLDER_IMG_ALT_RE = /^(image|photo|picture|logo|icon|graphic)$/i;
const GENERIC_LINK_TEXT = new Set(['click here', 'read more', 'more', 'here', 'learn more', 'this', 'link', 'details', 'continue', 'go', 'see more', 'more info', 'info', 'view more', 'this link', 'click', 'download']);

function nonEmpty(value: string | undefined): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

function attr(el: Element, name: string): string | undefined {
    return el.attribs[name];
}

function isFilenameAlt(alt: string, src: string | undefined): boolean {
    const trimmed = alt.trim();
    if (!trimmed) return false;
    if (FILENAME_ALT_RE.test(trimmed) || /^IMG_\d+/i.test(trimmed) || /^DSC_?\d+/i.test(trimmed)) return true;
    if (GENERIC_IMG_ALT_RE.test(trimmed) || PLACEHOLDER_IMG_ALT_RE.test(trimmed)) return true;
    if (src) {
        const base = src.split('/').pop() ?? '';
        const stem = base.replace(/\.[a-z0-9]+$/i, '').replace(/[-_]/g, ' ').trim().toLowerCase();
        if (stem && stem === trimmed.toLowerCase()) return true;
    }
    return false;
}

/** 判断是否存在 `label[for]` 指向该 id；用属性相等过滤而非拼接选择器，避免页面可控 id 注入/抛错。 */
function hasLabelFor($: CheerioAPI, id: string): boolean {
    return $('label').toArray().some((label) => attr(label, 'for') === id);
}

/** 表单控件可访问标签判定：label[for]/包裹 label/aria-label/labelledby/title/input[type=image] alt 任一满足即可。 */
function hasLabel($: CheerioAPI, el: Element): { ok: boolean; reason?: string } {
    const id = attr(el, 'id');
    if (id && hasLabelFor($, id)) return { ok: true };
    let parent: Element | null = el;
    while (parent) {
        if (parent.tagName === 'label') return { ok: true };
        parent = isElement(parent.parent) ? (parent.parent as Element) : null;
    }
    if (nonEmpty(attr(el, 'aria-label'))) return { ok: true };
    const labelledBy = attr(el, 'aria-labelledby');
    if (labelledBy) {
        const ids = labelledBy.split(/\s+/).filter(Boolean);
        if (ids.length && ids.every((ref) => elementById($, ref))) return { ok: true };
        return { ok: false, reason: `aria-labelledby points to a missing id (${labelledBy})` };
    }
    if (nonEmpty(attr(el, 'title'))) return { ok: true };
    if (el.tagName === 'input' && (attr(el, 'type') ?? '').toLowerCase() === 'image' && nonEmpty(attr(el, 'alt'))) return { ok: true };
    return { ok: false };
}

function isSkipLink($: CheerioAPI, el: Element): boolean {
    const href = (attr(el, 'href') ?? '').trim();
    if (!href.startsWith('#') || href.length < 2) return false;
    const label = (accessibleName($, el) ?? '').toLowerCase();
    if (/skip|jump to|main content|navigation|contenido principal/.test(label)) return true;
    const target = elementById($, href.slice(1));
    return !!target && (target.tagName === 'main' || (attr(target, 'role') ?? '') === 'main' || /^main|content$/i.test(attr(target, 'id') ?? ''));
}

function viewportProblem(content: string): string | null {
    const directives = content.split(/[;,]/).map((d) => d.trim().toLowerCase()).filter(Boolean);
    for (const directive of directives) {
        const [key, rawValue] = directive.split('=').map((s) => s.trim());
        if (key === 'user-scalable' && (rawValue === 'no' || rawValue === '0')) return 'user-scalable=no disables pinch zoom';
        if (key === 'maximum-scale') {
            const value = Number.parseFloat(rawValue ?? '');
            if (Number.isFinite(value) && value < 2) return `maximum-scale=${rawValue} caps zoom below 200%`;
        }
    }
    return null;
}

function normalizeLinkText(text: string): string {
    return text
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function patchIds(ids: string[]): string {
    return ids.map((id) => `id="${id}"`).join(', ');
}

export const WCAG_RULES: readonly WcagRule[] = [
    {
        id: 'html-lang',
        name: 'Document language',
        criterion: '3.1.1',
        criterionTitle: 'Language of Page',
        level: 'A',
        impact: 'serious',
        description: 'The <html> element must carry a valid, non-empty lang attribute.',
        run: ({ $ }) => {
            const html = $('html').first();
            const el = html[0];
            if (!el) return [];
            const lang = attr(el, 'lang');
            if (nonEmpty(lang) && LANG_RE.test(lang.trim())) return [];
            const message = lang === undefined ? '<html> has no lang attribute' : `<html lang="${lang}"> is empty or not a valid BCP 47 tag`;
            return [{ message, element: el, patch: { after: buildOpenTag(el, { lang: 'en' }), note: 'Replace "en" with the page\'s primary language tag (e.g. de, pt-BR, zh-Hans).' } }];
        },
    },
    {
        id: 'doc-title',
        name: 'Page title',
        criterion: '2.4.2',
        criterionTitle: 'Page Titled',
        level: 'A',
        impact: 'critical',
        description: 'Every page needs a non-empty <title> that describes its topic.',
        run: ({ $ }) => {
            const titles = $('title');
            const text = titles.first().text();
            if (titles.length > 0 && text.trim().length > 0) return [];
            const head = $('head').first()[0] ?? $('html').first()[0];
            if (!head) return [];
            const h1 = $('h1').first()[0];
            const fallback = $('meta[property="og:title" i]').first().attr('content') ?? (h1 ? textOf($, h1) : '') ?? '';
            const title = fallback.trim() || 'Descriptive page title';
            return [{ message: titles.length === 0 ? 'No <title> element in <head>' : '<title> is empty', element: head, patch: { after: `<title>${title} | Site name</title>`, note: 'Place the <title> inside <head>; keep it under ~60 characters and unique per page.' } }];
        },
    },
    {
        id: 'viewport-zoom',
        name: 'Viewport zoom',
        criterion: '1.4.4',
        criterionTitle: 'Resize text',
        level: 'AA',
        impact: 'serious',
        description: 'Do not disable pinch zoom or cap maximum-scale below 2.',
        run: ({ $ }) => {
            const out: RawViolation[] = [];
            $('meta[name="viewport" i]').each((_i, el) => {
                const content = attr(el, 'content') ?? '';
                const problem = viewportProblem(content);
                if (!problem) return;
                const kept = content
                    .split(/[;,]/)
                    .map((d) => d.trim())
                    .filter((d) => d && !/^user-scalable\s*=/i.test(d) && !/^maximum-scale\s*=/i.test(d));
                const fixed = kept.length ? kept.join(', ') : 'width=device-width, initial-scale=1';
                out.push({ message: `${problem} (${content})`, element: el, patch: { after: buildOpenTag(el, { content: fixed }), note: 'Low-vision users must be able to zoom to 200%.' } });
            });
            return out;
        },
    },
    {
        id: 'img-alt',
        name: 'Image alternative text',
        criterion: '1.1.1',
        criterionTitle: 'Non-text Content',
        level: 'A',
        impact: 'critical',
        description: 'Every <img> needs an alt attribute; decorative images use alt="".',
        run: ({ $ }) => {
            const out: RawViolation[] = [];
            $('img').each((_i, el) => {
                const hasAlt = Object.prototype.hasOwnProperty.call(el.attribs, 'alt');
                const alt = attr(el, 'alt');
                const src = attr(el, 'src');
                if (!hasAlt) {
                    out.push({
                        message: `<img src="${truncate(src ?? '(no src)', 60)}"> has no alt attribute`,
                        element: el,
                        patch: { after: buildOpenTag(el, { alt: src ? altFromFilename(src) : 'Describe the image purpose' }), note: 'Describe what the image conveys; use alt="" only for purely decorative images.' },
                    });
                    return;
                }
                if (alt && isFilenameAlt(alt, src)) {
                    out.push({
                        message: `alt="${alt}" is a filename or placeholder, not a description`,
                        element: el,
                        patch: { after: buildOpenTag(el, { alt: altFromFilename(src ?? alt) }), note: 'Replace with the information the image conveys (or alt="" if decorative).' },
                    });
                }
            });
            return out;
        },
    },
    {
        id: 'form-label',
        name: 'Form control labels',
        criterion: '3.3.2',
        criterionTitle: 'Labels or Instructions (with 1.3.1 and 4.1.2)',
        level: 'A',
        impact: 'critical',
        description: 'Every input, select and textarea needs a programmatic label.',
        run: ({ $ }) => {
            const out: RawViolation[] = [];
            $('input, select, textarea').each((_i, el) => {
                if (el.tagName === 'input') {
                    const type = (attr(el, 'type') ?? 'text').toLowerCase();
                    if (['hidden', 'submit', 'reset', 'button'].includes(type)) return;
                }
                const check = hasLabel($, el);
                if (check.ok) return;
                const id = attr(el, 'id');
                const fieldId = id || `field-${el.tagName}-${$('input, select, textarea').index(el) + 1}`;
                const after = id ? `<label for="${id}">Descriptive label</label>\n${buildOpenTag(el)}` : `<label for="${fieldId}">Descriptive label</label>\n${buildOpenTag(el, { id: fieldId })}`;
                out.push({
                    message: check.reason ?? `<${el.tagName}${attr(el, 'name') ? ` name="${attr(el, 'name')}"` : ''}> has no associated label (no label[for], wrapping <label>, aria-label or aria-labelledby)`,
                    element: el,
                    patch: { after, note: 'Keep the label visible; placeholder text is not a label.' },
                });
            });
            return out;
        },
    },
    {
        id: 'empty-links-buttons',
        name: 'Empty links and icon-only buttons',
        criterion: '2.4.4',
        criterionTitle: 'Link Purpose (In Context) (with 4.1.2)',
        level: 'A',
        impact: 'serious',
        description: 'Links and buttons need an accessible name.',
        run: ({ $ }) => {
            const out: RawViolation[] = [];
            $('a[href], button').each((_i, el) => {
                const name = accessibleName($, el);
                if (name) return;
                const kind = el.tagName === 'a' ? 'link' : 'button';
                const href = attr(el, 'href');
                out.push({
                    message: `Empty ${kind}${href ? ` (href="${truncate(href, 50)}")` : ''}: no text, aria-label, labelled text or alt on an inner image`,
                    element: el,
                    patch: { after: buildOpenTag(el, { 'aria-label': el.tagName === 'a' ? 'Descriptive link destination' : 'Descriptive action' }), note: 'Visible text is best; for icon-only controls aria-label is the minimum.' },
                });
            });
            return out;
        },
    },
    {
        id: 'positive-tabindex',
        name: 'Positive tabindex',
        criterion: '2.4.3',
        criterionTitle: 'Focus Order',
        level: 'A',
        impact: 'serious',
        description: 'tabindex greater than 0 creates an unpredictable focus order.',
        run: ({ $ }) => {
            const out: RawViolation[] = [];
            $('[tabindex]').each((_i, el) => {
                const value = Number.parseInt(attr(el, 'tabindex') ?? '', 10);
                if (!Number.isFinite(value) || value <= 0) return;
                out.push({ message: `tabindex="${value}" moves this element ahead of natural DOM order`, element: el, patch: { after: buildOpenTag(el, { tabindex: '0' }), note: 'Remove tabindex to follow DOM order; use 0 only when the element must be focusable.' } });
            });
            return out;
        },
    },
    {
        id: 'clickable-div',
        name: 'Clickable non-interactive elements',
        criterion: '2.1.1',
        criterionTitle: 'Keyboard (with 4.1.2)',
        level: 'A',
        impact: 'critical',
        description: 'div/span with onclick must get role="button", tabindex="0" and a keyboard handler.',
        run: ({ $ }) => {
            const out: RawViolation[] = [];
            $('div, span, p, li, td, th, tr, i, b, strong, em, a, section, article').each((_i, el) => {
                const hasClick = Object.keys(el.attribs).some((k) => /^on(click|mousedown|mouseup|touchstart)$/i.test(k));
                const role = (attr(el, 'role') ?? '').toLowerCase();
                if (!hasClick && role !== 'button') return;
                if (el.tagName === 'a' && nonEmpty(attr(el, 'href')) && role !== 'button') return;
                const keyboard = ['onkeydown', 'onkeyup', 'onkeypress'].some((k) => nonEmpty(attr(el, k)));
                const focusable = attr(el, 'tabindex') === '0' || (el.tagName === 'a' && nonEmpty(attr(el, 'href')));
                if (role === 'button' && focusable && (keyboard || el.tagName === 'a')) return;
                const missing = [role !== 'button' ? 'role="button"' : null, !focusable ? 'tabindex="0"' : null, !keyboard ? 'a keydown handler (Enter / Space)' : null].filter(Boolean);
                out.push({
                    message: `<${el.tagName}> with ${hasClick ? 'an inline click handler' : 'role="button"'} is not keyboard operable: missing ${missing.join(', ')}`,
                    element: el,
                    patch: {
                        after: buildOpenTag(el, { role: 'button', tabindex: '0', onkeydown: "if(event.key==='Enter'||event.key===' '){event.preventDefault();this.click();}" }),
                        note: 'Prefer a native <button>; keep the visible focus indicator.',
                    },
                });
            });
            return out;
        },
    },
    {
        id: 'main-landmark-skip',
        name: 'Bypass blocks',
        criterion: '2.4.1',
        criterionTitle: 'Bypass Blocks',
        level: 'A',
        impact: 'serious',
        description: 'A <main> landmark or a skip-to-content link lets keyboard users skip repeated navigation.',
        run: ({ $ }) => {
            const hasMain = $('main, [role="main"]').length > 0;
            if (hasMain) return [];
            let skip = false;
            $('a[href]').each((_i, el) => {
                if (isSkipLink($, el)) {
                    skip = true;
                    return false;
                }
                return true;
            });
            if (skip) return [];
            const body = $('body').first()[0];
            if (!body) return [];
            return [
                {
                    message: 'No <main> landmark and no skip-to-content link: keyboard users tab through the full header navigation on every page',
                    element: body,
                    patch: { after: `<a href="#main" class="skip-link">Skip to main content</a>\n<main id="main">\n  …page content…\n</main>`, note: 'Put the skip link first inside <body> and make it visible on focus.' },
                },
            ];
        },
    },
    {
        id: 'heading-order',
        name: 'Heading structure',
        criterion: '1.3.1',
        criterionTitle: 'Info and Relationships (with 2.4.6)',
        level: 'A',
        impact: 'moderate',
        description: 'Exactly one h1 and no skipped heading levels.',
        run: ({ $ }) => {
            const out: RawViolation[] = [];
            const headings = $('h1, h2, h3, h4, h5, h6').toArray();
            if (!headings.some((h) => h.tagName === 'h1')) {
                const body = $('body').first()[0];
                if (body) out.push({ message: 'No <h1>: the page has no top-level heading', element: body, patch: { after: '<h1>Page title</h1>', note: 'Add one h1 that names the page topic.' } });
            }
            let previous = 0;
            for (const heading of headings) {
                const level = Number.parseInt(heading.tagName[1], 10);
                if (previous > 0 && level > previous + 1) {
                    const fixed = `h${previous + 1}`;
                    out.push({
                        message: `Heading level jumps from h${previous} to h${level}`,
                        element: heading,
                        patch: { after: buildOpenTag(heading).replace(/^<h\d/, `<${fixed}`), note: `Use <${fixed}> (or restructure the preceding headings) and update the closing tag.` },
                    });
                }
                previous = level;
            }
            return out;
        },
    },
    {
        id: 'iframe-title',
        name: 'Frame title',
        criterion: '4.1.2',
        criterionTitle: 'Name, Role, Value',
        level: 'A',
        impact: 'serious',
        description: 'Every iframe needs a title attribute describing its content.',
        run: ({ $ }) => {
            const out: RawViolation[] = [];
            $('iframe').each((_i, el) => {
                if (nonEmpty(attr(el, 'title')) && !/^(iframe|frame|untitled)/i.test(attr(el, 'title') ?? '')) return;
                const src = attr(el, 'src');
                out.push({ message: `iframe${src ? ` (${truncate(src, 50)})` : ''} has no meaningful title attribute`, element: el, patch: { after: buildOpenTag(el, { title: 'Descriptive frame purpose' }), note: 'Describe what the embedded content is, e.g. "Contact form" or "Video player".' } });
            });
            return out;
        },
    },
    {
        // 重复 id 规则：id 可能含引号，查询引用关系时不能用选择器拼接（防注入）。
        id: 'duplicate-ids',
        name: 'Duplicate ids',
        criterion: '4.1.2',
        criterionTitle: 'Name, Role, Value',
        level: 'A',
        impact: 'serious',
        description: 'Duplicate id attributes break label[for], aria-labelledby and in-page links.',
        run: ({ $ }) => {
            const out: RawViolation[] = [];
            const seen = new Map<string, Element>();
            const reported = new Set<string>();
            $('[id]').each((_i, el) => {
                const id = attr(el, 'id') ?? '';
                if (!id) return;
                const first = seen.get(id);
                if (!first) {
                    seen.set(id, el);
                    return;
                }
                // 页面可控 id 不能拼进 CSS 选择器（含引号会抛 Error）；统一用属性相等/分词扫描。
                const references: string[] = [];
                if (hasLabelFor($, id)) references.push(`label[for="${id}"]`);
                const labelledByBroken = $('[aria-labelledby]').toArray().some((candidate) => (attr(candidate, 'aria-labelledby') ?? '').split(/\s+/).includes(id));
                if (labelledByBroken) references.push(`[aria-labelledby~="${id}"]`);
                const anchorBroken = $('a[href]').toArray().some((candidate) => attr(candidate, 'href') === `#${id}`);
                if (anchorBroken) references.push(`a[href="#${id}"]`);
                const message = reported.has(id)
                    ? `id="${id}" appears again (3rd+ occurrence)`
                    : `Duplicate id="${id}"${references.length ? ` — breaks ${references.join(', ')}` : ''}`;
                reported.add(id);
                out.push({ message, element: el, patch: { after: buildOpenTag(el, { id: `${id}-2` }), note: `Update references (${patchIds([id])}) if they pointed at this element.` } });
            });
            return out;
        },
    },
    {
        id: 'link-text',
        name: 'Non-descriptive link text',
        criterion: '2.4.4',
        criterionTitle: 'Link Purpose (In Context)',
        level: 'A',
        impact: 'moderate',
        description: 'Generic link text such as "click here" or "read more" fails out of context.',
        run: ({ $ }) => {
            const out: RawViolation[] = [];
            $('a[href]').each((_i, el) => {
                if (nonEmpty(attr(el, 'aria-label')) || nonEmpty(attr(el, 'aria-labelledby'))) return;
                const name = accessibleName($, el) ?? '';
                if (!GENERIC_LINK_TEXT.has(normalizeLinkText(name))) return;
                out.push({ message: `Link text "${collapseWhitespace(name)}" is not descriptive`, element: el, patch: { after: buildOpenTag(el, { 'aria-label': 'Descriptive destination' }), note: 'Prefer rewriting the visible text, e.g. "Read the pricing guide".' } });
            });
            return out;
        },
    },
    {
        id: 'table-headers',
        name: 'Table headers',
        criterion: '1.3.1',
        criterionTitle: 'Info and Relationships',
        level: 'A',
        impact: 'serious',
        description: 'Data tables need <th> cells (or a caption / accessible name).',
        run: ({ $ }) => {
            const out: RawViolation[] = [];
            $('table').each((_i, el) => {
                const role = (attr(el, 'role') ?? '').toLowerCase();
                if (role === 'presentation' || role === 'none') return;
                if ($(el).find('th').length > 0) return;
                if (nonEmpty(attr(el, 'aria-label')) || nonEmpty(attr(el, 'aria-labelledby'))) return;
                const caption = $(el).find('caption').filter((_j, c) => textOf($, c).length > 0);
                if (caption.length > 0) return;
                const rows = $(el).find('tr').length;
                if (rows < 2) return;
                const firstRowCells = $(el).find('tr').first().find('td, th').length;
                out.push({
                    message: `Data table (${rows} rows) has no <th> and no <caption> or aria-label`,
                    element: el,
                    patch: { after: `${buildOpenTag(el)}\n  <caption>Table purpose</caption>\n  <tr>${Array.from({ length: Math.max(1, firstRowCells) }, () => '<th scope="col">Header</th>').join('')}</tr>`, note: 'Mark up header cells with <th scope="col"> / <th scope="row">.' },
                });
            });
            return out;
        },
    },
    {
        id: 'media-autoplay',
        name: 'Autoplaying media',
        criterion: '1.4.2',
        criterionTitle: 'Audio Control',
        level: 'A',
        impact: 'serious',
        description: 'Autoplaying audio/video must be muted or offer controls.',
        run: ({ $ }) => {
            const out: RawViolation[] = [];
            $('video, audio').each((_i, el) => {
                const attrs = Object.keys(el.attribs).map((k) => k.toLowerCase());
                if (!attrs.includes('autoplay')) return;
                if (attrs.includes('muted') || attrs.includes('controls')) return;
                const after = el.tagName === 'video' ? buildOpenTag(el, { muted: '' }) : buildOpenTag(el, { autoplay: null });
                out.push({
                    message: `<${el.tagName} autoplay> is neither muted nor controllable: audio starts without a way to stop it`,
                    element: el,
                    patch: { after, note: el.tagName === 'video' ? 'Add muted (and ideally controls); never autoplay sound.' : 'Remove autoplay; let the user start audio explicitly.' },
                });
            });
            return out;
        },
    },
];

function altFromFilename(src: string): string {
    const stem = (src.split('/').pop() ?? src).replace(/\.[a-z0-9]+$/i, '').replace(/[-_]+/g, ' ').trim();
    return stem ? `Describe what ${stem} shows` : 'Describe the image purpose';
}

export const RULE_IDS: readonly string[] = WCAG_RULES.map((r) => r.id);
export const RULE_COUNT = WCAG_RULES.length;
