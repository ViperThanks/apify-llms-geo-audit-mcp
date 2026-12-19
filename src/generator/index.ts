/**
 * generate_llms_txt_and_teaser: drafts a spec-compliant /llms.txt from the page's navigation and anchors,
 * runs the GEO + WCAG analyzers on the same material and renders a one-page B2B teaser audit card with
 * the top 3 evidence-backed red flags. Fully deterministic (no timestamps, stable ordering).
 */

import { load } from 'cheerio';
import { accessibleName, isExternal, resolveUrl } from '../util/html.js';
import { collapseWhitespace, truncate } from '../util/text.js';
import { auditGeoAiReadiness, safeHost } from '../geo/audit.js';
import { runWcagQuickcheck, WCAG_DISCLAIMER } from '../wcag/quickcheck.js';
import { IMPACT_ORDER, WCAG_RULES } from '../wcag/rules.js';
import { safeFetch, type SafeFetcher } from '../net/safe-fetch.js';
import type { AuditGeoOutput, GenerateInput, GenerateOutput, RedFlag, WcagQuickcheckOutput } from '../schemas.js';

export interface GeneratorDeps {
    fetcher?: SafeFetcher;
    maxLinksPerCategory?: number;
}

interface LinkCategory {
    name: string;
    optional: boolean;
    keywords: Set<string>;
    description: (label: string) => string;
}

const CATEGORIES: LinkCategory[] = [
    { name: 'Docs', optional: false, keywords: new Set(['docs', 'doc', 'documentation', 'guide', 'guides', 'manual', 'help', 'support', 'api', 'reference', 'tutorial', 'tutorials', 'learn', 'faq', 'faqs', 'knowledge-base', 'developer', 'developers']), description: (l) => `${l}: what the reader will learn or configure.` },
    { name: 'Pricing', optional: false, keywords: new Set(['pricing', 'plans', 'plan', 'billing', 'quote', 'calculator']), description: (l) => `${l}: included features and who each plan is for.` },
    { name: 'Product', optional: false, keywords: new Set(['product', 'products', 'feature', 'features', 'solutions', 'solution', 'use-cases', 'use-case', 'integrations', 'integrations', 'platform', 'how-it-works', 'demo', 'demos', 'overview', 'tour']), description: (l) => `${l}: capabilities and outcomes.` },
    { name: 'Blog', optional: false, keywords: new Set(['blog', 'news', 'posts', 'articles', 'article', 'changelog', 'updates', 'release-notes', 'releases']), description: (l) => `${l}: latest article or release note.` },
    { name: 'About', optional: false, keywords: new Set(['about', 'company', 'team', 'careers', 'career', 'jobs', 'contact', 'press', 'story', 'customers', 'case-studies', 'testimonials']), description: (l) => `${l}: company background and contact details.` },
    { name: 'Legal', optional: true, keywords: new Set(['privacy', 'terms', 'legal', 'cookies', 'security', 'compliance', 'gdpr', 'dpa', 'sla', 'imprint']), description: (l) => `${l}: legal terms and data handling.` },
];

const SKIP_EXTENSIONS = /\.(pdf|zip|gz|tar|png|jpe?g|gif|webp|svg|ico|mp4|mp3|wav|css|js|json|xml|csv|xlsx?|docx?)$/i;

export interface ExtractedLink {
    label: string;
    href: string;
    description: string | null;
    priority: number;
    order: number;
}

export function extractLinks(html: string, baseUrl: string): { links: ExtractedLink[]; origin: string | null } {
    const $ = load(html);
    let origin: string | null = null;
    try {
        origin = new URL(baseUrl).origin;
    } catch {
        origin = null;
    }
    const seen = new Set<string>();
    const links: ExtractedLink[] = [];
    let order = 0;
    $('a[href]').each((_i, el) => {
        const href = (el.attribs['href'] ?? '').trim();
        if (!href || href.startsWith('#') || /^(mailto|tel|javascript|ftp|sms):/i.test(href) || SKIP_EXTENSIONS.test(href.split('?')[0])) return;
        const resolved = resolveUrl(href, baseUrl);
        if (!resolved) return;
        if (origin && isExternal(resolved, baseUrl)) return;
        const clean = resolved.split('#')[0];
        if (seen.has(clean)) return;
        const label = collapseWhitespace(accessibleName($, el) ?? '');
        if (!label) return;
        seen.add(clean);
        const inNav = $(el).closest('nav, header, [role="navigation"]').length > 0;
        const explicit = (el.attribs['title'] ?? '').trim() || null;
        links.push({ label: truncate(label, 80), href: clean, description: explicit, priority: inNav ? 0 : 1, order: order++ });
    });
    return { links, origin };
}

export function categorizeLinks(links: ExtractedLink[], maxPerCategory: number): GenerateOutput['extracted']['categories'] {
    const used = new Set<string>();
    const categories: GenerateOutput['extracted']['categories'] = [];
    for (const category of CATEGORIES) {
        const members = links
            .filter((link) => !used.has(link.href))
            .filter((link) => {
                const segments = pathSegments(link.href);
                return segments.some((segment) => category.keywords.has(segment));
            })
            .sort((a, b) => a.priority - b.priority || a.order - b.order)
            .slice(0, maxPerCategory);
        if (!members.length) continue;
        for (const member of members) used.add(member.href);
        categories.push({
            name: category.name,
            optional: category.optional,
            links: members.map((m) => ({ label: m.label, href: m.href, description: m.description ?? category.description(m.label) })),
        });
    }
    return categories;
}

function pathSegments(href: string): string[] {
    try {
        return new URL(href)
            .pathname.split('/')
            .filter(Boolean)
            .map((s) => decodeURIComponent(s).toLowerCase().replace(/\.(html?|php|asp(x)?)$/, ''));
    } catch {
        return [];
    }
}

export function extractTitle(html: string, host: string, brandName?: string, tagline?: string): { title: string; summary: string; brand: string } {
    const $ = load(html);
    const metaDescription = $('meta[name="description" i]').first().attr('content')?.trim() ?? '';
    const ogDescription = $('meta[property="og:description" i]').first().attr('content')?.trim() ?? '';
    const ogSiteName = $('meta[property="og:site_name" i]').first().attr('content')?.trim() ?? '';
    const docTitle = $('title').first().text().replace(/\s+/g, ' ').trim();
    const h1 = $('h1')
        .first()
        .text()
        .replace(/\s+/g, ' ')
        .trim();
    const brand = (brandName ?? '').trim() || ogSiteName || docTitle.split(/\s[|–—-]\s/)[0].trim() || h1 || host;
    const title = (brandName ?? '').trim() || docTitle || h1 || `${brand} — ${host}`;
    let firstParagraph = '';
    $('main p, article p, p').each((_i, el) => {
        const text = $(el).text().replace(/\s+/g, ' ').trim();
        if (text.length >= 40) {
            firstParagraph = text;
            return false;
        }
        return true;
    });
    const summary = (tagline ?? '').trim() || metaDescription || ogDescription || firstParagraph || `${brand} — ${host}: ${h1 || 'product, documentation and pricing overview'}.`;
    return { title, summary: collapseWhitespace(truncate(summary, 300)), brand };
}

export function renderLlmsTxt(title: string, summary: string, categories: GenerateOutput['extracted']['categories']): string {
    const lines: string[] = [`# ${title}`, '', `> ${summary}`, ''];
    for (const category of categories) {
        lines.push(`## ${category.name}${category.optional ? ' (optional)' : ''}`, '');
        for (const link of category.links) {
            lines.push(`- [${link.label}](${link.href}): ${link.description ?? 'Description.'}`);
        }
        lines.push('');
    }
    return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

export function collectRedFlags(geo: AuditGeoOutput, wcag: Omit<WcagQuickcheckOutput, 'billing'>): RedFlag[] {
    const weight = (priority: string): number => (priority === 'P0' || priority === 'critical' ? 3 : priority === 'P1' || priority === 'serious' ? 2 : 1);
    const candidates: Array<RedFlag & { weight: number; sourceOrder: number; order: number }> = [];
    geo.findings.forEach((finding, index) => {
        candidates.push({ rank: 0, source: 'GEO', priority: finding.priority, title: finding.title, evidence: finding.evidence, fix: finding.fix, weight: weight(finding.priority), sourceOrder: 0, order: index });
    });
    const byRule = new Map<string, WcagQuickcheckOutput['violations']>();
    for (const violation of wcag.violations) {
        const list = byRule.get(violation.ruleId) ?? [];
        list.push(violation);
        byRule.set(violation.ruleId, list);
    }
    for (const [ruleId, list] of byRule) {
        const first = list[0];
        const extra = list.length > 1 ? ` (${list.length} instances)` : '';
        candidates.push({
            rank: 0,
            source: 'WCAG',
            priority: first.impact,
            title: `WCAG ${first.criterion} ${first.criterionTitle}: ${first.ruleName}${extra}`,
            evidence: list
                .slice(0, 3)
                .map((v) => `line ${v.line ?? '?'}: ${v.message}`)
                .join('; '),
            fix: list
                .slice(0, 2)
                .map((v) => `${v.patch.before}  →  ${v.patch.after}`)
                .join('\n'),
            weight: weight(first.impact),
            sourceOrder: 1,
            order: WCAG_RULES.findIndex((r) => r.id === ruleId) * 100 + IMPACT_ORDER[first.impact],
        });
    }
    candidates.sort((a, b) => b.weight - a.weight || a.sourceOrder - b.sourceOrder || a.order - b.order);
    const top: RedFlag[] = candidates.slice(0, 3);
    while (top.length < 3) {
        const passes: RedFlag[] = [];
        if (geo.crawlerSummary.accidentalSearchBlocks === 0) passes.push({ rank: 0, source: 'GEO', priority: 'none', title: `AI search crawlers are allowed (${geo.crawlerSummary.allowed}/${geo.checked.crawlers})`, evidence: 'robots.txt matrix', fix: 'Keep explicit Allow groups for OAI-SearchBot, PerplexityBot and Claude-SearchBot when robots.txt changes.' });
        if (geo.llmsTxt.compliant) passes.push({ rank: 0, source: 'GEO', priority: 'none', title: `/llms.txt is spec-compliant (grade ${geo.llmsTxt.grade})`, evidence: geo.llmsTxt.url ?? '', fix: 'Refresh it when navigation changes.' });
        if (wcag.summary.critical === 0) passes.push({ rank: 0, source: 'WCAG', priority: 'none', title: 'No critical static accessibility violations', evidence: `${wcag.summary.rulesChecked - wcag.summary.rulesTriggered} of ${wcag.summary.rulesChecked} rules passed`, fix: WCAG_DISCLAIMER });
        const fill = passes.find((p) => !top.some((t) => t.title === p.title));
        if (!fill) break;
        top.push(fill);
    }
    return top.map((flag, index) => ({ ...flag, rank: index + 1 }));
}

export function renderTeaser(args: { url: string; host: string; geo: AuditGeoOutput; wcag: Omit<WcagQuickcheckOutput, 'billing'>; redFlags: RedFlag[]; llmsTxt: string }): string {
    const { geo, wcag, redFlags, host, url, llmsTxt } = args;
    const lines: string[] = [];
    lines.push('# AI Search Readiness & Accessibility — Teaser Audit Card', '');
    lines.push(`**Site:** ${host} · **URL:** ${url} · **Method:** static HTML analysis (no JavaScript rendering) · **Checked:** ${geo.checked.crawlers} AI crawlers, llms.txt spec, structured data, ${wcag.summary.rulesChecked} WCAG 2.2 AA rules`, '');
    lines.push('| GEO / AI-citation readiness | WCAG 2.2 AA quick-check | AI crawlers allowed | Accessibility red flags |');
    lines.push('|---|---|---|---|');
    lines.push(`| **${geo.geoScore}/100** (grade ${geo.grade}) | **${wcag.wcagQuickScore}/100** | ${geo.crawlerSummary.allowed}/${geo.checked.crawlers} | ${wcag.summary.critical} critical · ${wcag.summary.serious} serious · ${wcag.summary.moderate} moderate |`, '');
    lines.push('## Top 3 red flags', '');
    redFlags.forEach((flag) => {
        lines.push(`### ${flag.rank}. ${flag.title}`);
        lines.push(`- **Source:** ${flag.source} · **Priority:** ${flag.priority}`);
        if (flag.evidence) lines.push(`- **Evidence:** ${flag.evidence}`);
        lines.push('- **Fix:**', '```', flag.fix, '```', '');
    });
    lines.push('## What this means for AI visibility (GEO)', '');
    if (geo.crawlerSummary.accidentalSearchBlocks > 0) {
        const tokens = geo.crawlerMatrix.filter((v) => v.accidentalSearchBlock).map((v) => v.crawler);
        lines.push(`- ${tokens.length} AI search crawler${tokens.length > 1 ? 's are' : ' is'} blocked by robots.txt (${tokens.join(', ')}): the site cannot be cited by ChatGPT search, Perplexity or Claude answers until an explicit \`Allow\` group is added.`);
    } else {
        lines.push(`- All tracked AI search crawlers are allowed by robots.txt (${geo.crawlerSummary.allowed}/${geo.checked.crawlers} overall allowed${geo.crawlerSummary.blocked ? `; ${geo.crawlerSummary.blockedTokens.join(', ')} blocked` : ''}).`);
    }
    if (geo.llmsTxt.present) {
        lines.push(`- \`/llms.txt\` is published (grade ${geo.llmsTxt.grade}, spec-compliant: ${geo.llmsTxt.compliant ? 'yes' : 'no'}${geo.llmsTxt.specIssues.length ? `; ${geo.llmsTxt.specIssues.slice(0, 2).join('; ')}` : ''}).`);
    } else {
        lines.push('- `/llms.txt` is not published — AI assistants have no curated entry point for the product. A spec-compliant draft is included below.');
    }
    const sd = geo.structuredData;
    lines.push(`- Structured data: <title> ${sd.title ? 'yes' : 'no'}, meta description ${sd.metaDescription ? 'yes' : 'no'}, canonical ${sd.canonical ? 'yes' : 'no'}, OpenGraph ${sd.og.count}/6, JSON-LD types: ${sd.jsonLd.types.length ? sd.jsonLd.types.slice(0, 5).join(', ') : 'none'}.`);
    lines.push('', '## What this means for EAA / WCAG 2.2 AA', '');
    lines.push(`- ${wcag.summary.violations} static violation${wcag.summary.violations === 1 ? '' : 's'} across ${wcag.summary.rulesTriggered} of ${wcag.summary.rulesChecked} rules (${wcag.summary.critical} critical, ${wcag.summary.serious} serious, ${wcag.summary.moderate} moderate). Copy-paste HTML patches are in the full \`quickcheck_wcag22_html\` report.`);
    lines.push('- Static analysis covers the rule-derivable part of AA; keyboard operation, screen-reader output, contrast and focus visibility need a manual pass for an EAA (EN 301 549) conformance statement.');
    lines.push('', '## Suggested next steps', '');
    lines.push('1. Fix the three items above — each is a small, localized change for a developer.');
    lines.push('2. Deploy `/llms.txt` (draft below) at the site root and link it from the docs navigation.');
    lines.push('3. Re-run `audit_geo_ai_readiness` and `quickcheck_wcag22_html` to confirm, then schedule a manual keyboard / screen-reader pass.');
    lines.push('', '## Draft `/llms.txt`', '', '```markdown', llmsTxt.trimEnd(), '```', '');
    lines.push('---', '_Generated by `llms-geo-audit-mcp` — technical quick-check, not legal advice. Static HTML analysis complements (does not replace) manual keyboard and screen-reader testing._');
    return `${lines.join('\n')}\n`;
}

export async function generateLlmsTxtAndTeaser(input: GenerateInput, deps: GeneratorDeps = {}): Promise<Omit<GenerateOutput, 'billing'>> {
    const fetcher = deps.fetcher ?? safeFetch;
    const maxPerCategory = deps.maxLinksPerCategory ?? 8;
    let url = (input.baseUrl ?? '').trim();
    let html = input.html ?? '';
    let robotsTxt = typeof input.robotsTxt === 'string' ? input.robotsTxt : null;
    let llmsTxt = typeof input.llmsTxt === 'string' ? input.llmsTxt : null;
    let mode: 'live' | 'offline' = 'offline';

    if (typeof input.url === 'string' && input.url.trim()) {
        mode = 'live';
        const page = await fetcher(input.url.trim(), { accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5', timeoutMs: input.timeoutMs, maxBytes: input.maxBytes });
        url = page.url || input.url.trim();
        html = page.ok ? page.text : '';
        const site = (path: string) => {
            try {
                return new URL(path, url).href;
            } catch {
                return url;
            }
        };
        const [robots, llms] = await Promise.all([fetcher(site('/robots.txt'), { accept: 'text/plain', timeoutMs: input.timeoutMs, maxBytes: input.maxBytes }), fetcher(site('/llms.txt'), { accept: 'text/plain', timeoutMs: input.timeoutMs, maxBytes: input.maxBytes })]);
        robotsTxt = robots.ok ? robots.text : null;
        llmsTxt = llms.ok ? llms.text : null;
    }

    const host = safeHost(url);
    const geo = await auditGeoAiReadiness({ baseUrl: url, html, robotsTxt, llmsTxt, llmsFullTxt: null });
    const wcag = runWcagQuickcheck(html, { url, mode: mode === 'live' ? 'live' : 'html', includePassed: false });

    const { title, summary, brand } = extractTitle(html, host, input.brandName, input.tagline);
    const { links } = extractLinks(html, url || `https://${host}/`);
    const categories = categorizeLinks(links, maxPerCategory);
    const llmsDraft = renderLlmsTxt(title, summary, categories);
    const redFlags = collectRedFlags(geo, wcag);
    const teaser = renderTeaser({ url, host, geo, wcag, redFlags, llmsTxt: llmsDraft });

    const existing = geo.llmsTxt.present ? { present: true, compliant: geo.llmsTxt.compliant, grade: geo.llmsTxt.grade } : { present: false, compliant: false, grade: null };

    return {
        target: { url, host, mode },
        llmsTxtFileName: '/llms.txt',
        llmsTxt: llmsDraft,
        extracted: { title, summary, brandName: brand, linkCount: links.length, categories },
        existingLlmsTxt: existing,
        scores: {
            geoScore: geo.geoScore,
            geoGrade: geo.grade,
            wcagScore: wcag.wcagQuickScore,
            crawlersAllowed: geo.crawlerSummary.allowed,
            crawlersChecked: geo.checked.crawlers,
            critical: wcag.summary.critical,
            serious: wcag.summary.serious,
            moderate: wcag.summary.moderate,
        },
        topRedFlags: redFlags,
        teaser,
        disclaimer: WCAG_DISCLAIMER,
    };
}
