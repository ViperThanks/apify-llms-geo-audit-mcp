/**
 * generate_llms_txt_and_teaser: drafts a spec-compliant /llms.txt from the page's navigation and anchors,
 * runs the GEO + WCAG analyzers on the same material and renders a one-page B2B teaser audit card with
 * the top 3 evidence-backed red flags. Fully deterministic (no timestamps, stable ordering).
 */

import { load } from 'cheerio';
import { accessibleName, isExternal, resolveUrl } from '../util/html.js';
import { collapseWhitespace, truncate } from '../util/text.js';
import { auditGeoFromMaterial, gatherGeoMaterial, safeHost } from '../geo/audit.js';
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

/** 单行化：去掉换行/控制字符并压缩空白，防止标题、描述或标签破坏 /llms.txt 的行结构。 */
function sanitizeInline(text: string): string {
    return collapseWhitespace(text.replace(/[\u0000-\u001f\u007f]+/g, ' '));
}

/** 链接标签消毒：剔除 Markdown 链接语法字符 `[ ] ( )`，避免锚文本逃逸成指向第三方的链接。 */
export function sanitizeLinkLabel(label: string): string {
    return sanitizeInline(label.replace(/[[\]()]/g, ' '));
}

/** 链接 URL 中的括号/空白做百分号编码，保证 Markdown `(url)` 语法不被截断。 */
function sanitizeMarkdownHref(href: string): string {
    return href.replace(/[()\s]/g, (ch) => encodeURIComponent(ch));
}

export interface ExtractedLink {
    label: string;
    href: string;
    description: string | null;
    priority: number;
    order: number;
}

/** 抽取同源站内链接（去掉锚点/mailto/外部/静态资源），标签与 title 做 Markdown 消毒。 */
export function extractLinks(html: string, baseUrl: string): { links: ExtractedLink[]; origin: string | null } {
    const $ = load(html);
    let origin: string | null = null;
    try {
        origin = new URL(baseUrl).origin;
    } catch {
        origin = null;
    }
    // 没有合法 baseUrl origin 时无法做同源校验，直接不抽取链接（避免绝对 href 引入第三方链接）。
    if (!origin) return { links: [], origin: null };
    const seen = new Set<string>();
    const links: ExtractedLink[] = [];
    let order = 0;
    $('a[href]').each((_i, el) => {
        const href = (el.attribs['href'] ?? '').trim();
        if (!href || href.startsWith('#') || /^(mailto|tel|javascript|ftp|sms):/i.test(href) || SKIP_EXTENSIONS.test(href.split('?')[0])) return;
        const resolved = resolveUrl(href, baseUrl);
        if (!resolved) return;
        if (isExternal(resolved, baseUrl)) return;
        const clean = resolved.split('#')[0];
        if (seen.has(clean)) return;
        const label = sanitizeLinkLabel(accessibleName($, el) ?? '');
        if (!label) return;
        seen.add(clean);
        const inNav = $(el).closest('nav, header, [role="navigation"]').length > 0;
        const explicit = sanitizeInline(el.attribs['title'] ?? '') || null;
        links.push({ label: truncate(label, 80), href: clean, description: explicit ? truncate(explicit, 200) : null, priority: inNav ? 0 : 1, order: order++ });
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

/** 渲染 /llms.txt 草稿；标题、摘要、标签与描述都做单行/语法消毒，href 中的括号与空白做编码。 */
export function renderLlmsTxt(title: string, summary: string, categories: GenerateOutput['extracted']['categories']): string {
    const lines: string[] = [`# ${sanitizeInline(title)}`, '', `> ${sanitizeInline(summary)}`, ''];
    for (const category of categories) {
        lines.push(`## ${sanitizeInline(category.name)}${category.optional ? ' (optional)' : ''}`, '');
        for (const link of category.links) {
            const label = sanitizeLinkLabel(link.label) || 'Link';
            const description = sanitizeInline(link.description ?? 'Description.') || 'Description.';
            lines.push(`- [${truncate(label, 80)}](${sanitizeMarkdownHref(link.href)}): ${description}`);
        }
        lines.push('');
    }
    return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

/** 合并 GEO findings 与 WCAG 违规并排序取 Top 3；不足 3 条时按 robots/llms.txt/WCAG 状态补确认项（严格区分未知策略）。 */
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
        // 确认项严格按 robots.status 分支：只有 ok 才能断言已允许；missing 说明默认允许；not-provided/error 标为未知。
        if (geo.robots.status === 'ok' && geo.crawlerSummary.accidentalSearchBlocks === 0) {
            passes.push({
                rank: 0,
                source: 'GEO',
                priority: 'none',
                title: geo.crawlerSummary.blocked === 0 ? `AI search crawlers are allowed (${geo.crawlerSummary.allowed}/${geo.checked.crawlers})` : `No AI search crawler is blocked (${geo.crawlerSummary.allowed}/${geo.checked.crawlers} crawlers allowed)`,
                evidence: 'robots.txt matrix',
                fix: 'Keep explicit Allow groups for OAI-SearchBot, PerplexityBot and Claude-SearchBot when robots.txt changes.',
            });
        } else if (geo.robots.status === 'missing') {
            passes.push({ rank: 0, source: 'GEO', priority: 'none', title: `No robots.txt — AI crawlers are allowed by default (${geo.checked.crawlers}/${geo.checked.crawlers})`, evidence: geo.robots.url ?? '/robots.txt', fix: 'Publish a robots.txt with explicit Allow groups so the crawler policy is reviewable.' });
        } else if (geo.robots.status === 'not-provided') {
            passes.push({ rank: 0, source: 'GEO', priority: 'none', title: 'robots.txt was not supplied — AI crawler policy is unknown', evidence: 'robots.txt not provided', fix: 'Pass robotsTxt (offline) or use url (live) to evaluate the AI crawler matrix.' });
        } else if (geo.robots.status === 'error') {
            passes.push({ rank: 0, source: 'GEO', priority: 'none', title: `robots.txt could not be read — AI crawler policy is unknown (HTTP ${geo.robots.httpStatus ?? 'n/a'})`, evidence: geo.robots.url ?? '/robots.txt', fix: 'Serve robots.txt as text/plain with HTTP 200 at the site root.' });
        }
        if (geo.llmsTxt.compliant) passes.push({ rank: 0, source: 'GEO', priority: 'none', title: `/llms.txt is spec-compliant (grade ${geo.llmsTxt.grade})`, evidence: geo.llmsTxt.url ?? '', fix: 'Refresh it when navigation changes.' });
        if (wcag.summary.critical === 0) passes.push({ rank: 0, source: 'WCAG', priority: 'none', title: 'No critical static accessibility violations', evidence: `${wcag.summary.rulesChecked - wcag.summary.rulesTriggered} of ${wcag.summary.rulesChecked} rules passed`, fix: WCAG_DISCLAIMER });
        const fill = passes.find((p) => !top.some((t) => t.title === p.title));
        if (!fill) break;
        top.push(fill);
    }
    return top.map((flag, index) => ({ ...flag, rank: index + 1 }));
}

/** 渲染一页 B2B Teaser 卡片：表格与正文按 robots/llms.txt 真实状态分支，未知策略不写肯定断言。 */
export function renderTeaser(args: { url: string; host: string; geo: AuditGeoOutput; wcag: Omit<WcagQuickcheckOutput, 'billing'>; redFlags: RedFlag[]; llmsTxt: string }): string {
    const { geo, wcag, redFlags, host, url, llmsTxt } = args;
    const lines: string[] = [];
    lines.push('# AI Search Readiness & Accessibility — Teaser Audit Card', '');
    lines.push(`**Site:** ${host} · **URL:** ${url} · **Method:** static HTML analysis (no JavaScript rendering) · **Checked:** ${geo.checked.crawlers} AI crawlers, llms.txt spec, structured data, ${wcag.summary.rulesChecked} WCAG 2.2 AA rules`, '');
    lines.push('| GEO / AI-citation readiness | WCAG 2.2 AA quick-check | AI crawlers allowed | Accessibility red flags |');
    lines.push('|---|---|---|---|');
    const crawlerCell = geo.robots.status === 'ok' ? `${geo.crawlerSummary.allowed}/${geo.checked.crawlers}` : geo.robots.status === 'missing' ? 'not set' : 'unknown';
    lines.push(`| **${geo.geoScore}/100** (grade ${geo.grade}) | **${wcag.wcagQuickScore}/100** | ${crawlerCell} | ${wcag.summary.critical} critical · ${wcag.summary.serious} serious · ${wcag.summary.moderate} moderate |`, '');
    lines.push('## Top 3 red flags', '');
    redFlags.forEach((flag) => {
        lines.push(`### ${flag.rank}. ${flag.title}`);
        lines.push(`- **Source:** ${flag.source} · **Priority:** ${flag.priority}`);
        if (flag.evidence) lines.push(`- **Evidence:** ${flag.evidence}`);
        lines.push('- **Fix:**', '```', flag.fix, '```', '');
    });
    lines.push('## What this means for AI visibility (GEO)', '');
    if (geo.robots.status === 'ok') {
        if (geo.crawlerSummary.accidentalSearchBlocks > 0) {
            const tokens = geo.crawlerMatrix.filter((v) => v.accidentalSearchBlock).map((v) => v.crawler);
            lines.push(`- ${tokens.length} AI search crawler${tokens.length > 1 ? 's are' : ' is'} blocked by robots.txt (${tokens.join(', ')}): the site cannot be cited by ChatGPT search, Perplexity or Claude answers until an explicit \`Allow\` group is added.`);
        } else {
            lines.push(`- All tracked AI search crawlers are allowed by robots.txt (${geo.crawlerSummary.allowed}/${geo.checked.crawlers} overall allowed${geo.crawlerSummary.blocked ? `; ${geo.crawlerSummary.blockedTokens.join(', ')} blocked` : ''}).`);
        }
    } else if (geo.robots.status === 'missing') {
        lines.push(`- No robots.txt was found (HTTP 404): AI crawlers are allowed by default (${geo.checked.crawlers}/${geo.checked.crawlers} not restricted).`);
    } else if (geo.robots.status === 'not-provided') {
        lines.push('- robots.txt was not supplied for this offline audit — AI-crawler policy is unknown and was not scored.');
    } else {
        lines.push(`- robots.txt could not be read (HTTP ${geo.robots.httpStatus ?? 'n/a'}) — AI-crawler policy is unknown.`);
    }
    if (geo.llmsTxt.present) {
        lines.push(`- \`/llms.txt\` is published (grade ${geo.llmsTxt.grade}, spec-compliant: ${geo.llmsTxt.compliant ? 'yes' : 'no'}${geo.llmsTxt.specIssues.length ? `; ${geo.llmsTxt.specIssues.slice(0, 2).join('; ')}` : ''}).`);
    } else if (geo.llmsTxt.status === 'error') {
        lines.push(`- \`/llms.txt\` could not be read (HTTP ${geo.llmsTxt.httpStatus ?? 'n/a'}) — presence is unknown. A spec-compliant draft is included below.`);
    } else if (geo.llmsTxt.status === 'not-provided') {
        lines.push('- `/llms.txt` was not supplied for this offline audit — presence is unknown. A spec-compliant draft is included below.');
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

/** 生成 /llms.txt 草稿与 Teaser 卡片：与 audit 共用同一份抓取素材，live 失败保留真实 finding 与 HTTP 状态。 */
export async function generateLlmsTxtAndTeaser(input: GenerateInput, deps: GeneratorDeps = {}): Promise<Omit<GenerateOutput, 'billing'>> {
    const fetcher = deps.fetcher ?? safeFetch;
    const maxPerCategory = deps.maxLinksPerCategory ?? 8;
    // live 模式复用 audit 的抓取素材（页面/robots/llms/llms-full 与 HTTP 状态），不再把失败压成 null 走 offline 语义。
    const material = await gatherGeoMaterial(input, fetcher);
    const url = material.url;
    const html = material.html ?? '';
    const mode: 'live' | 'offline' = material.mode;
    const host = safeHost(url);
    const geo = auditGeoFromMaterial(material);
    const wcag = await runWcagQuickcheck(html, { url, mode: mode === 'live' ? 'live' : 'html', includePassed: false });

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
