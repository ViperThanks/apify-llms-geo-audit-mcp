/**
 * llms.txt parser and grader following the llmstxt.org proposal:
 *
 *   # Title                          (H1, the only required element)
 *   > Short summary.                 (blockquote)
 *   Optional top-level links         (zero or more markdown links)
 *   ## Section                       (H2 sections, each a list of markdown links, "(optional)" allowed)
 *   - [Name](url): description
 */

import { collapseWhitespace, truncate } from '../util/text.js';

export interface LlmsLink {
    label: string;
    href: string;
    description: string | null;
}

export interface LlmsSection {
    heading: string;
    optional: boolean;
    links: LlmsLink[];
    freeTextLines: number;
}

export interface LlmsTxtAnalysis {
    h1: string | null;
    h1Count: number;
    summary: string | null;
    topLevelLinks: LlmsLink[];
    sections: LlmsSection[];
    totalLinks: number;
    describedLinks: number;
    freeTextLines: number;
    specIssues: string[];
    compliant: boolean;
    /** 0–25 points contributed to the GEO score. */
    points: number;
    grade: 'A' | 'B' | 'C' | 'D' | 'F';
}

const LINK_RE = /^\s*(?:[-*+]\s*)?\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)(?:\s*:\s*(.*?))?\s*$/;
const H2_RE = /^\s*##\s+(.+?)\s*$/;
const H1_RE = /^\s*#\s+(.+?)\s*$/;
const OPTIONAL_RE = /\s*\((optional|opt\.?)\)\s*$/i;

export function gradeFromPoints(points: number, thresholds: [number, number, number, number]): 'A' | 'B' | 'C' | 'D' | 'F' {
    if (points >= thresholds[0]) return 'A';
    if (points >= thresholds[1]) return 'B';
    if (points >= thresholds[2]) return 'C';
    if (points >= thresholds[3]) return 'D';
    return 'F';
}

export function parseLlmsTxt(text: string): LlmsTxtAnalysis {
    const lines = (text ?? '').replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
    const h1s: string[] = [];
    const summaryLines: string[] = [];
    const topLevelLinks: LlmsLink[] = [];
    const sections: LlmsSection[] = [];
    const issues: string[] = [];
    let freeTextLines = 0;
    let inSections = false;
    let current: LlmsSection | null = null;

    lines.forEach((rawLine, index) => {
        const line = rawLine.replace(/\s+$/, '');
        if (!line.trim()) return;
        if (H1_RE.test(line)) {
            const match = H1_RE.exec(line)!;
            if (index > 0 && sections.length > 0) issues.push(`line ${index + 1}: a second H1 ("${truncate(match[1], 40)}") found; llms.txt allows exactly one H1 at the top`);
            h1s.push(match[1].trim());
            return;
        }
        const h2 = H2_RE.exec(line);
        if (h2) {
            const optional = OPTIONAL_RE.test(h2[1]);
            const heading = (optional ? h2[1].replace(OPTIONAL_RE, '') : h2[1]).trim();
            if (!heading) issues.push(`line ${index + 1}: empty H2 heading`);
            current = { heading: heading || '(empty)', optional, links: [], freeTextLines: 0 };
            sections.push(current);
            inSections = true;
            return;
        }
        if (/^\s*>/.test(line)) {
            const content = line.replace(/^\s*>\s?/, '');
            if (!inSections && sections.length === 0) {
                summaryLines.push(content.trim());
            } else {
                issues.push(`line ${index + 1}: blockquote inside a section is not part of the llms.txt format`);
                if (current) current.freeTextLines += 1;
            }
            return;
        }
        const link = LINK_RE.exec(line);
        if (link) {
            const parsed: LlmsLink = { label: collapseWhitespace(link[1]), href: link[2], description: link[3] ? collapseWhitespace(link[3]) || null : null };
            if (current && inSections) {
                current.links.push(parsed);
            } else {
                if (inSections) issues.push(`line ${index + 1}: link outside any H2 section after sections began`);
                topLevelLinks.push(parsed);
            }
            return;
        }
        if (/^\s*#{3,}\s/.test(line)) {
            issues.push(`line ${index + 1}: H3+ heading ("${truncate(line.trim(), 40)}") — only H1 and H2 are allowed`);
            return;
        }
        if (/^\s*(?:[-*+]\s+)?(?:https?:\/\/|www\.)/i.test(line.trim()) || /^\s*<[^>]+>\s*$/.test(line)) {
            issues.push(`line ${index + 1}: bare URL without a markdown link label`);
            return;
        }
        freeTextLines += 1;
        if (current && inSections) current.freeTextLines += 1;
    });

    const h1 = h1s[0] ?? null;
    if (h1s.length === 0) issues.unshift('missing H1 title (`# Project name`) — the only required element');
    if (h1s.length > 1) issues.unshift('more than one H1');
    const summary = summaryLines.length ? collapseWhitespace(summaryLines.join(' ')) : null;
    if (!summary) issues.push('missing blockquote summary (`> One-sentence description`) directly under the H1');
    if (summary && summary.length > 300) issues.push(`summary is ${summary.length} characters; keep it under 300 so models can skim it`);

    const allLinks = [...topLevelLinks, ...sections.flatMap((s) => s.links)];
    for (const section of sections) {
        if (section.links.length === 0) issues.push(`section "${section.heading}" has no markdown links`);
        if (section.freeTextLines > 0) issues.push(`section "${section.heading}" contains ${section.freeTextLines} free-text line(s); use link descriptions instead`);
    }
    for (const link of allLinks) {
        if (!/^(https?:\/\/|\/|#|\.\/)/.test(link.href)) issues.push(`link "${truncate(link.label, 30)}" has a relative href without a leading slash ("${truncate(link.href, 40)}")`);
    }
    const described = allLinks.filter((l) => l.description).length;
    if (allLinks.length > 0 && described / allLinks.length < 0.8) issues.push(`${allLinks.length - described} of ${allLinks.length} links lack a ": description" suffix`);
    if (topLevelLinks.length > 0 && sections.length === 0) issues.push('links found but no H2 sections — group links under H2 headings (Docs, Pricing, API, …)');

    let points = 0;
    if (h1s.length === 1) points += 8;
    else if (h1s.length > 1) points += 4;
    if (summary && summary.length <= 300) points += 6;
    else if (summary) points += 3;
    if (sections.length > 0) points += 4;
    if (sections.length > 0 && sections.every((s) => s.links.length > 0)) points += 3;
    else if (sections.length > 0) points += 1;
    if (allLinks.length > 0 && described / allLinks.length >= 0.8) points += 2;
    if (freeTextLines === 0 && (h1s.length > 0 || sections.length > 0 || allLinks.length > 0)) points += 2;
    else if (freeTextLines > 0) points += 1;

    const compliant = h1s.length === 1 && !!summary && sections.length > 0 && sections.every((s) => s.links.length > 0) && freeTextLines === 0;
    return {
        h1,
        h1Count: h1s.length,
        summary,
        topLevelLinks,
        sections,
        totalLinks: allLinks.length,
        describedLinks: described,
        freeTextLines,
        specIssues: issues,
        compliant,
        points,
        grade: gradeFromPoints(points, [24, 18, 12, 6]),
    };
}

export interface LlmsFullStatus {
    present: boolean;
    url: string | null;
    httpStatus: number | null;
    bytes: number;
    h1: string | null;
    isMarkdown: boolean;
}

export function analyzeLlmsFull(text: string | null, url: string | null, httpStatus: number | null): LlmsFullStatus {
    if (text === null || text === undefined) return { present: false, url, httpStatus, bytes: 0, h1: null, isMarkdown: false };
    const bytes = Buffer.byteLength(text, 'utf8');
    const h1 = H1_RE.exec(text.split(/\r\n|\r|\n/).find((l) => H1_RE.test(l)) ?? '');
    const isMarkdown = /(^|\n)#{1,2}\s+\S/.test(text) || /\[[^\]]+\]\([^)]+\)/.test(text);
    return { present: bytes > 0, url, httpStatus, bytes, h1: h1 ? h1[1].trim() : null, isMarkdown };
}
