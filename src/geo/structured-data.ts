/**
 * Structured data & extractability analysis (pure HTML parsing, no JS execution):
 * title, meta description, canonical, OpenGraph, JSON-LD types, semantic landmarks and text-to-HTML ratio.
 */

import type { CheerioAPI } from 'cheerio';
import { collapseWhitespace, countWords, roundTo } from '../util/text.js';
import { resolveUrl } from '../util/html.js';

export const TARGET_JSON_LD_TYPES = ['Organization', 'SoftwareApplication', 'FAQPage', 'Product', 'Article'] as const;

export interface JsonLdReport {
    /** Distinct @type values found across all JSON-LD blocks (including @graph). */
    types: string[];
    /** Which of the five high-value types are present. */
    targetTypes: string[];
    blocks: number;
    parseErrors: number;
    contexts: string[];
}

export interface OpenGraphReport {
    title: string | null;
    description: string | null;
    image: string | null;
    url: string | null;
    siteName: string | null;
    type: string | null;
    /** Number of the six core og: properties present. */
    count: number;
}

export interface SemanticReport {
    hasMain: boolean;
    hasArticle: boolean;
    hasNav: boolean;
    hasHeader: boolean;
    hasFooter: boolean;
    lang: string | null;
    h1Count: number;
    headingOutline: string[];
    wordCount: number;
    /** Visible text characters divided by HTML source characters (0–1). */
    textToHtmlRatio: number;
}

export interface LinkReport {
    total: number;
    internal: number;
    external: number;
    withoutText: number;
}

export interface ImageReport {
    total: number;
    missingAlt: number;
}

export interface StructuredDataReport {
    title: string | null;
    titleLength: number;
    metaDescription: string | null;
    descriptionLength: number;
    canonical: string | null;
    canonicalIsSelf: boolean;
    robotsMeta: string[];
    og: OpenGraphReport;
    jsonLd: JsonLdReport;
    semantic: SemanticReport;
    links: LinkReport;
    images: ImageReport;
}

export function collectJsonLd($: CheerioAPI, baseUrl: string): JsonLdReport {
    const types = new Set<string>();
    const contexts = new Set<string>();
    let parseErrors = 0;
    let blocks = 0;
    const visit = (node: unknown): void => {
        if (Array.isArray(node)) {
            node.forEach(visit);
            return;
        }
        if (!node || typeof node !== 'object') return;
        const record = node as Record<string, unknown>;
        if (record['@graph']) visit(record['@graph']);
        const context = record['@context'];
        if (typeof context === 'string') contexts.add(context);
        else if (Array.isArray(context)) for (const c of context) if (typeof c === 'string') contexts.add(c);
        const type = record['@type'];
        if (typeof type === 'string') types.add(type);
        else if (Array.isArray(type)) for (const t of type) if (typeof t === 'string') types.add(t);
    };
    $('script[type="application/ld+json"]').each((_i, el) => {
        blocks += 1;
        const raw = $(el).text();
        if (!raw.trim()) return;
        try {
            visit(JSON.parse(raw));
        } catch {
            parseErrors += 1;
        }
    });
    const list = [...types].sort();
    const targetTypes = TARGET_JSON_LD_TYPES.filter((t) => list.includes(t));
    void baseUrl;
    return { types: list, targetTypes, blocks, parseErrors, contexts: [...contexts].sort() };
}

function metaContent($: CheerioAPI, selector: string): string | null {
    const value = $(selector).first().attr('content');
    return value && value.trim() ? collapseWhitespace(value) : null;
}

export function analyzeStructuredData($: CheerioAPI, html: string, baseUrl: string): StructuredDataReport {
    const titleRaw = $('title').first().text();
    const title = titleRaw.trim() ? collapseWhitespace(titleRaw) : null;
    const description = metaContent($, 'meta[name="description" i], meta[property="description" i]');
    const canonicalRaw = $('link[rel="canonical" i]').first().attr('href');
    const canonical = canonicalRaw ? resolveUrl(canonicalRaw.trim(), baseUrl) : null;
    const canonicalIsSelf = canonical !== null && canonical === baseUrl;
    const robotsMeta: string[] = [];
    $('meta[name="robots" i]').each((_i, el) => {
        const content = $(el).attr('content');
        if (content) robotsMeta.push(...content.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
    });

    const ogProps: Record<string, string | null> = {
        title: metaContent($, 'meta[property="og:title" i]'),
        description: metaContent($, 'meta[property="og:description" i]'),
        image: metaContent($, 'meta[property="og:image" i]'),
        url: metaContent($, 'meta[property="og:url" i]'),
        siteName: metaContent($, 'meta[property="og:site_name" i]'),
        type: metaContent($, 'meta[property="og:type" i]'),
    };
    const og: OpenGraphReport = {
        title: ogProps.title,
        description: ogProps.description,
        image: ogProps.image,
        url: ogProps.url,
        siteName: ogProps.siteName,
        type: ogProps.type,
        count: Object.values(ogProps).filter(Boolean).length,
    };

    const langRaw = $('html').first().attr('lang') ?? $('html').first().attr('xml:lang');
    const lang = langRaw && langRaw.trim() ? langRaw.trim() : null;
    const body = $('body');
    const bodyHtml = body.html() ?? html;
    const text = collapseWhitespace(body.text().replace(/\s+/g, ' '));
    const textToHtmlRatio = bodyHtml.length > 0 ? roundTo(text.length / bodyHtml.length, 3) : 0;
    const headingOutline: string[] = [];
    $('h1, h2, h3').slice(0, 12).each((_i, el) => {
        const label = collapseWhitespace($(el).text());
        if (label) headingOutline.push(`${el.tagName.toUpperCase()}: ${label.slice(0, 60)}`);
    });

    let internal = 0;
    let external = 0;
    let withoutText = 0;
    const anchors = $('a[href]');
    let baseOrigin: string | null = null;
    try {
        baseOrigin = new URL(baseUrl).origin;
    } catch {
        baseOrigin = null;
    }
    anchors.each((_i, el) => {
        const href = (el.attribs['href'] ?? '').trim();
        const label = collapseWhitespace($(el).text());
        if (!label && !(el.attribs['aria-label'] ?? '').trim() && $(el).find('img[alt]').length === 0) withoutText += 1;
        const resolved = resolveUrl(href, baseUrl);
        if (!resolved) return;
        try {
            if (new URL(resolved).origin === baseOrigin) internal += 1;
            else external += 1;
        } catch {
            /* ignore unparsable */
        }
    });

    const images = $('img');
    const missingAlt = images.filter((_i, el) => !Object.prototype.hasOwnProperty.call(el.attribs, 'alt')).length;

    return {
        title,
        titleLength: title?.length ?? 0,
        metaDescription: description,
        descriptionLength: description?.length ?? 0,
        canonical,
        canonicalIsSelf,
        robotsMeta,
        og,
        jsonLd: collectJsonLd($, baseUrl),
        semantic: {
            hasMain: $('main, [role="main"]').length > 0,
            hasArticle: $('article').length > 0,
            hasNav: $('nav, [role="navigation"]').length > 0,
            hasHeader: $('header').length > 0,
            hasFooter: $('footer').length > 0,
            lang,
            h1Count: $('h1').length,
            headingOutline,
            wordCount: countWords(text),
            textToHtmlRatio,
        },
        links: { total: anchors.length, internal, external, withoutText },
        images: { total: images.length, missingAlt },
    };
}
