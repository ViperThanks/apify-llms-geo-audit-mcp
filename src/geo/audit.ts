/**
 * GEO / AI 搜索就绪度审计：robots.txt AI 爬虫矩阵、llms.txt 规范评分、结构化数据与可提取性，
 * 汇总为 0–100 分、A–F 等级与带修复片段的优先级 findings。
 */

import { load } from 'cheerio';
import { analyzeStructuredData } from './structured-data.js';
import { AI_CRAWLERS, evaluateCrawlers, parseRobots, summarizeCrawlers, type CrawlerVerdict } from './robots.js';
import { analyzeLlmsFull, parseLlmsTxt } from './llmstxt.js';
import { safeFetch, type SafeFetcher } from '../net/safe-fetch.js';
import { RULES_VERIFIED_ON } from '../version.js';
import type { AuditGeoInput, AuditGeoOutput, CrawlerVerdictDto, GeoFinding } from '../schemas.js';

export interface GeoAuditDeps {
    fetcher?: SafeFetcher;
}

type RobotsStatus = AuditGeoOutput['robots']['status'];
type LlmsStatus = AuditGeoOutput['llmsTxt']['status'];

/**
 * 审计所需的全部输入素材（live 抓取结果或 offline 传入内容）。
 * generator 与 audit 共用同一份 Material，避免 live 模式把抓取失败降级成 offline 语义而丢失 finding。
 */
export interface GeoAuditMaterial {
    mode: 'live' | 'offline';
    url: string;
    html: string | null;
    pageStatus: number | null;
    pageError: string | null;
    robotsTxt: string | null;
    robotsStatus: RobotsStatus;
    robotsHttpStatus: number | null;
    robotsError: string | null;
    llmsTxt: string | null;
    llmsStatus: LlmsStatus;
    llmsHttpStatus: number | null;
    llmsFullTxt: string | null;
    llmsFullStatus: number | null;
    fetchedAt: string | null;
}

/** gatherGeoMaterial 接受的最小输入形状（AuditGeoInput 与 GenerateInput 均满足）。 */
export type GeoMaterialInput = Pick<AuditGeoInput, 'url' | 'baseUrl' | 'html' | 'robotsTxt' | 'llmsTxt' | 'llmsFullTxt' | 'timeoutMs' | 'maxBytes'>;

function siteUrl(base: string, pathname: string): string {
    try {
        return new URL(pathname, base).href;
    } catch {
        return base;
    }
}

/**
 * 抓取 live 素材或规范化 offline 输入。
 * HTTP 404 记为 missing，其余失败记为 error；页面失败保留 pageStatus/pageError 供 P0 finding 使用。
 */
export async function gatherGeoMaterial(input: GeoMaterialInput, fetcher: SafeFetcher): Promise<GeoAuditMaterial> {
    if (typeof input.url === 'string' && input.url.trim()) {
        const page = await fetcher(input.url.trim(), { accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5', timeoutMs: input.timeoutMs, maxBytes: input.maxBytes });
        const base = page.url || input.url.trim();
        const [robots, llms, llmsFull] = await Promise.all([
            fetcher(siteUrl(base, '/robots.txt'), { accept: 'text/plain,*/*;q=0.5', timeoutMs: input.timeoutMs, maxBytes: input.maxBytes }),
            fetcher(siteUrl(base, '/llms.txt'), { accept: 'text/plain,*/*;q=0.5', timeoutMs: input.timeoutMs, maxBytes: input.maxBytes }),
            fetcher(siteUrl(base, '/llms-full.txt'), { accept: 'text/plain,*/*;q=0.5', timeoutMs: input.timeoutMs, maxBytes: input.maxBytes }),
        ]);
        const classify = (result: { ok: boolean; status: number | null; errorCode?: string; text: string }): { text: string | null; status: 'ok' | 'missing' | 'error'; httpStatus: number | null } => {
            if (result.ok) return { text: result.text, status: 'ok', httpStatus: result.status };
            if (result.status === 404) return { text: null, status: 'missing', httpStatus: 404 };
            return { text: null, status: 'error', httpStatus: result.status };
        };
        const robotsClass = classify(robots);
        const llmsClass = classify(llms);
        return {
            mode: 'live',
            url: base,
            html: page.ok ? page.text : null,
            pageStatus: page.status,
            pageError: page.ok ? null : `${page.errorCode ?? 'NETWORK'}: ${page.error ?? 'fetch failed'}`,
            robotsTxt: robotsClass.text,
            robotsStatus: robotsClass.status,
            robotsHttpStatus: robotsClass.httpStatus,
            robotsError: robots.ok ? null : `${robots.errorCode ?? 'NETWORK'}: ${robots.error ?? 'fetch failed'}`,
            llmsTxt: llmsClass.text,
            llmsStatus: llmsClass.status === 'ok' ? 'present' : llmsClass.status,
            llmsHttpStatus: llmsClass.httpStatus,
            llmsFullTxt: llmsFull.ok ? llmsFull.text : null,
            llmsFullStatus: llmsFull.status,
            fetchedAt: new Date().toISOString(),
        };
    }
    const base = (input.baseUrl ?? '').trim();
    return {
        mode: 'offline',
        url: base,
        html: input.html ?? '',
        pageStatus: null,
        pageError: null,
        robotsTxt: typeof input.robotsTxt === 'string' ? input.robotsTxt : null,
        robotsStatus: typeof input.robotsTxt === 'string' ? 'ok' : 'not-provided',
        robotsHttpStatus: null,
        robotsError: null,
        llmsTxt: typeof input.llmsTxt === 'string' ? input.llmsTxt : null,
        llmsStatus: typeof input.llmsTxt === 'string' ? 'present' : 'not-provided',
        llmsHttpStatus: null,
        llmsFullTxt: typeof input.llmsFullTxt === 'string' ? input.llmsFullTxt : null,
        llmsFullStatus: null,
        fetchedAt: null,
    };
}

export function gradeFromScore(score: number): AuditGeoOutput['grade'] {
    if (score >= 90) return 'A';
    if (score >= 80) return 'B';
    if (score >= 70) return 'C';
    if (score >= 60) return 'D';
    return 'F';
}

const LLMS_TEMPLATE = (title: string, summary: string, base: string): string => `# ${title}

> ${summary}

## Docs

- [Getting started](${siteUrl(base, '/docs')}): One-paragraph description of what the reader will learn.

## Pricing

- [Plans and pricing](${siteUrl(base, '/pricing')}): What each plan includes and who it is for.`;

/** 对外入口：抓取素材后执行审计；generator 可复用 gatherGeoMaterial + auditGeoFromMaterial 避免重复抓取。 */
export async function auditGeoAiReadiness(input: AuditGeoInput, deps: GeoAuditDeps = {}): Promise<AuditGeoOutput> {
    const fetcher = deps.fetcher ?? safeFetch;
    return auditGeoFromMaterial(await gatherGeoMaterial(input, fetcher));
}

/** 基于已确定的 Material 执行全部 GEO 分析（纯同步、确定性）。 */
export function auditGeoFromMaterial(material: GeoAuditMaterial): AuditGeoOutput {
    const findings: GeoFinding[] = [];

    const $ = load(material.html ?? '');
    const structured = analyzeStructuredData($, material.html ?? '', material.url);
    const host = safeHost(material.url);

    // ── robots.txt ────────────────────────────────────────────────────────────────────────────────────────
    const parsed = parseRobots(material.robotsTxt ?? '');
    let matrix: CrawlerVerdict[] = [];
    if (material.robotsStatus === 'ok') {
        matrix = evaluateCrawlers(parsed);
    } else {
        matrix = AI_CRAWLERS.map((c) => ({
            crawler: c.token,
            vendor: c.vendor,
            role: c.role,
            allowed: true,
            basis: 'no-rule' as const,
            group: 'none' as const,
            matchedRule: null,
            isSearchCrawler: c.isSearchCrawler,
            accidentalSearchBlock: false,
        }));
    }
    // robots.txt 状态非 ok（missing/not-provided/error）时不能对外表现为 12/12 已允许：计数归零并记入 unknown。
    const crawlerSummary =
        material.robotsStatus === 'ok'
            ? summarizeCrawlers(matrix)
            : { allowed: 0, blocked: 0, accidentalSearchBlocks: 0, blockedTokens: [], unknown: AI_CRAWLERS.length };
    let crawlerPoints = 30;
    if (material.robotsStatus !== 'ok') crawlerPoints = 0;
    for (const verdict of matrix) {
        if (verdict.allowed) continue;
        crawlerPoints -= verdict.isSearchCrawler ? 8 : 4;
    }
    crawlerPoints = Math.max(0, crawlerPoints);

    if (material.robotsStatus === 'ok') {
        for (const verdict of matrix) {
            if (verdict.allowed) continue;
            const crawler = AI_CRAWLERS.find((c) => c.token === verdict.crawler);
            const purpose = crawler?.purpose ?? verdict.role;
            const fix = `User-agent: ${verdict.crawler}\nAllow: /`;
            if (verdict.isSearchCrawler) {
                findings.push({
                    id: `ROBOTS-SEARCH-BLOCK-${slug(verdict.crawler)}`,
                    priority: 'P0',
                    category: 'robots',
                    title: `${verdict.crawler} (${verdict.vendor}) is blocked — the site cannot appear in ${verdict.vendor === 'OpenAI' ? 'ChatGPT search' : verdict.vendor === 'Perplexity' ? 'Perplexity answers' : 'Claude answers'}`,
                    detail: `Search crawlers are the ones that surface your pages as citations. Blocking ${verdict.crawler} removes the whole site from that engine's index; most teams block it by accident with a blanket Disallow. ${verdict.matchedRule ? `Matched: ${verdict.matchedRule}.` : ''}`,
                    evidence: `${verdict.basis}${verdict.matchedRule ? ` — ${verdict.matchedRule}` : ''}`,
                    fix,
                });
            } else if (verdict.role === 'user-fetch' || verdict.role === 'browse') {
                findings.push({
                    id: `ROBOTS-BLOCK-${slug(verdict.crawler)}`,
                    priority: 'P1',
                    category: 'robots',
                    title: `${verdict.crawler} is blocked — links to your site fail to open inside ${verdict.vendor} products`,
                    detail: `${purpose}. Users pasting your URL get "could not fetch" instead of a preview. ${verdict.matchedRule ? `Matched: ${verdict.matchedRule}.` : ''}`,
                    evidence: `${verdict.basis}${verdict.matchedRule ? ` — ${verdict.matchedRule}` : ''}`,
                    fix,
                });
            } else {
                findings.push({
                    id: `ROBOTS-BLOCK-${slug(verdict.crawler)}`,
                    priority: 'P2',
                    category: 'robots',
                    title: `${verdict.crawler} is blocked (${verdict.role}) — intentional?`,
                    detail: `${purpose}. Blocking training crawlers is a legitimate choice; keep it if intentional, otherwise add an explicit Allow group. ${verdict.matchedRule ? `Matched: ${verdict.matchedRule}.` : ''}`,
                    evidence: `${verdict.basis}${verdict.matchedRule ? ` — ${verdict.matchedRule}` : ''}`,
                    fix,
                });
            }
        }
        if (parsed.wildcardDisallowRoot && matrix.some((v) => !v.allowed && v.group === 'wildcard')) {
            const blocked = matrix.filter((v) => !v.allowed && v.group === 'wildcard').map((v) => v.crawler);
            findings.push({
                id: 'ROBOTS-WILDCARD-DISALLOW-ROOT',
                priority: 'P0',
                category: 'robots',
                title: `robots.txt disallows "/" for every crawler (*) — ${blocked.length} AI crawler(s) inherit the blanket block`,
                detail: `A blanket \`Disallow: /\` in the \`*\` group applies to every bot without its own group. Affected: ${blocked.join(', ')}. Add explicit Allow groups for the crawlers you want to welcome, or scope the disallow to private paths.`,
                evidence: 'User-agent: *\nDisallow: /',
                fix: `User-agent: *\nDisallow: /admin/\n\nUser-agent: OAI-SearchBot\nAllow: /\n\nUser-agent: PerplexityBot\nAllow: /\n\nUser-agent: Claude-SearchBot\nAllow: /`,
            });
        }
        const withRules = matrix.filter((v) => v.group !== 'none');
        if (withRules.length === 0) {
            findings.push({
                id: 'ROBOTS-NO-AI-GROUPS',
                priority: 'P2',
                category: 'robots',
                title: 'robots.txt has no AI-crawler groups — policy is implicit',
                detail: 'Without explicit groups every AI crawler is allowed by default. Add groups so the policy is intentional and reviewable.',
                evidence: `${parsed.groups.length} group(s), none for the 12 tracked AI crawlers`,
                fix: 'User-agent: OAI-SearchBot\nAllow: /\n\nUser-agent: PerplexityBot\nAllow: /\n\nUser-agent: Claude-SearchBot\nAllow: /\n\n# Training crawlers: keep, remove, or disallow deliberately\nUser-agent: GPTBot\nAllow: /',
            });
        }
    } else if (material.robotsStatus === 'missing') {
        findings.push({
            id: 'ROBOTS-MISSING',
            priority: 'P2',
            category: 'robots',
            title: 'No robots.txt — every AI crawler is allowed by default',
            detail: 'A missing robots.txt (HTTP 404) means no restrictions: search, training and user-fetch crawlers may all crawl. Publish one to make the policy explicit.',
            evidence: `GET ${siteUrl(material.url, '/robots.txt')} → 404`,
            fix: `# robots.txt — allow AI search crawlers, decide deliberately on training bots\nUser-agent: *\nAllow: /\n\nUser-agent: GPTBot\nDisallow: /\n\nSitemap: ${siteUrl(material.url, '/sitemap.xml')}`,
        });
    } else if (material.robotsStatus === 'not-provided') {
        findings.push({
            id: 'ROBOTS-NOT-PROVIDED',
            priority: 'P1',
            category: 'robots',
            title: 'robots.txt was not supplied for the offline audit',
            detail: 'The crawler matrix could not be evaluated. Pass robotsTxt (offline) or use url (live).',
            evidence: 'robotsTxt: not provided',
            fix: `Pass {"baseUrl": "...", "html": "...", "robotsTxt": "User-agent: *\nAllow: /"} or {"url": "https://example.com"}.`,
        });
    } else {
        findings.push({
            id: 'ROBOTS-FETCH-ERROR',
            priority: 'P1',
            category: 'robots',
            title: `robots.txt could not be read (HTTP ${material.robotsHttpStatus ?? 'n/a'})`,
            detail: material.robotsError ?? 'The fetch failed; crawler policy is unknown.',
            evidence: `${siteUrl(material.url, '/robots.txt')} → ${material.robotsError ?? 'error'}`,
            fix: 'Serve robots.txt as text/plain with HTTP 200 at the site root.',
        });
    }

    // ── llms.txt ────────────────────────────────────────────────────────────────────────────────────────
    const llmsAnalysis = parseLlmsTxt(material.llmsTxt ?? '');
    const llmsPresent = material.llmsStatus === 'present';
    let llmsPoints = llmsPresent ? llmsAnalysis.points : 0;
    if (llmsPresent && llmsAnalysis.totalLinks === 0) llmsPoints = Math.min(llmsPoints, 14);

    if (material.llmsStatus === 'missing') {
        findings.push({
            id: 'LLMS-TXT-MISSING',
            priority: 'P0',
            category: 'llms-txt',
            title: 'No /llms.txt — AI assistants have no curated entry point for your product',
            detail: 'ChatGPT, Claude, Perplexity and coding agents look for /llms.txt first. Without it they rely on whatever the crawler can piece together from navigation HTML.',
            evidence: `GET ${siteUrl(material.url, '/llms.txt')} → 404`,
            fix: LLMS_TEMPLATE(structured.title ?? host, structured.metaDescription ?? 'One-sentence description of the product and who it serves.', material.url),
        });
    } else if (material.llmsStatus === 'not-provided') {
        findings.push({
            id: 'LLMS-TXT-NOT-PROVIDED',
            priority: 'P1',
            category: 'llms-txt',
            title: 'llms.txt was not supplied for the offline audit',
            detail: 'Pass llmsTxt (offline) or use url (live); generate a spec-compliant draft with generate_llms_txt_and_teaser.',
            evidence: 'llmsTxt: not provided',
            fix: LLMS_TEMPLATE(structured.title ?? host, structured.metaDescription ?? 'One-sentence description.', material.url),
        });
    } else if (material.llmsStatus === 'error') {
        findings.push({
            id: 'LLMS-TXT-FETCH-ERROR',
            priority: 'P1',
            category: 'llms-txt',
            title: `/llms.txt could not be read (HTTP ${material.llmsHttpStatus ?? 'n/a'})`,
            detail: 'Serve /llms.txt as text/plain (or text/markdown) with HTTP 200.',
            evidence: `GET ${siteUrl(material.url, '/llms.txt')} → ${material.llmsHttpStatus ?? 'error'}`,
            fix: 'Serve /llms.txt with Content-Type: text/plain; charset=utf-8 and HTTP 200.',
        });
    } else if (!llmsAnalysis.compliant) {
        findings.push({
            id: 'LLMS-TXT-NON-COMPLIANT',
            priority: 'P1',
            category: 'llms-txt',
            title: `llms.txt exists but is not spec-compliant (grade ${llmsAnalysis.grade})`,
            detail: `Issues: ${llmsAnalysis.specIssues.join('; ') || 'none'}.`,
            evidence: `h1=${llmsAnalysis.h1 ? 'yes' : 'no'}, summary=${llmsAnalysis.summary ? 'yes' : 'no'}, sections=${llmsAnalysis.sections.length}, links=${llmsAnalysis.totalLinks}`,
            fix: LLMS_TEMPLATE(llmsAnalysis.h1 ?? structured.title ?? host, llmsAnalysis.summary ?? structured.metaDescription ?? 'One-sentence description.', material.url),
        });
    } else if (llmsAnalysis.grade !== 'A') {
        findings.push({
            id: 'LLMS-TXT-MINOR',
            priority: 'P2',
            category: 'llms-txt',
            title: `llms.txt is compliant but can be tightened (grade ${llmsAnalysis.grade})`,
            detail: `Issues: ${llmsAnalysis.specIssues.join('; ') || 'none'}.`,
            evidence: `${llmsAnalysis.totalLinks} links, ${llmsAnalysis.sections.length} sections`,
            fix: 'Add a ": description" to every link and keep the summary under 300 characters.',
        });
    }
    const llmsFull = analyzeLlmsFull(material.llmsFullTxt, siteUrl(material.url, '/llms-full.txt'), material.llmsFullStatus);
    if (material.mode === 'live' && !llmsFull.present) {
        findings.push({
            id: 'LLMS-FULL-MISSING',
            priority: 'P2',
            category: 'llms-txt',
            title: 'No /llms-full.txt — the detailed, link-free version is optional but helps deep answers',
            detail: 'llms-full.txt is the plain-markdown dump of the whole documentation; tools fetch it when a short answer is not enough.',
            evidence: `GET ${siteUrl(material.url, '/llms-full.txt')} → ${material.llmsFullStatus ?? 'n/a'}`,
            fix: 'Publish /llms-full.txt: the same H1, then every page as markdown without navigation chrome.',
        });
    }

    // ── structured data ───────────────────────────────────────────────────────────────────────────────────
    let sdPoints = 0;
    if (structured.title) sdPoints += structured.titleLength >= 15 && structured.titleLength <= 70 ? 6 : 3;
    else {
        findings.push({ id: 'SD-NO-TITLE', priority: 'P0', category: 'structured-data', title: 'Missing <title>', detail: 'The page title is the primary label every search and AI engine shows for the page.', evidence: '<head> has no <title>', fix: `<title>${structured.og.title ?? host} — describe the page in 15–70 characters</title>` });
    }
    if (structured.title && (structured.titleLength < 15 || structured.titleLength > 70)) {
        findings.push({ id: 'SD-TITLE-LENGTH', priority: 'P2', category: 'structured-data', title: `Title length ${structured.titleLength} is outside 15–70 characters`, detail: 'Overlong titles are truncated in answers; very short titles are uninformative.', evidence: `<title>${structured.title}</title>`, fix: `<title>${structured.title.slice(0, 65)}</title>` });
    }
    if (structured.metaDescription) sdPoints += structured.descriptionLength >= 50 && structured.descriptionLength <= 170 ? 6 : 3;
    else {
        findings.push({ id: 'SD-NO-DESCRIPTION', priority: 'P1', category: 'structured-data', title: 'Missing meta description', detail: 'Meta description is the snippet models quote most often when summarising a page.', evidence: 'no <meta name="description">', fix: `<meta name="description" content="${structured.og.description ?? 'One or two sentences (50–170 characters) describing the page value.'}">` });
    }
    if (structured.metaDescription && (structured.descriptionLength < 50 || structured.descriptionLength > 170)) {
        findings.push({ id: 'SD-DESCRIPTION-LENGTH', priority: 'P2', category: 'structured-data', title: `Meta description length ${structured.descriptionLength} is outside 50–170 characters`, detail: 'Keep the description in the 50–170 character window so it is not truncated.', evidence: `<meta name="description" content="${structured.metaDescription}">`, fix: `<meta name="description" content="${structured.metaDescription.slice(0, 160)}">` });
    }
    if (structured.canonical) sdPoints += 4;
    else {
        findings.push({ id: 'SD-NO-CANONICAL', priority: 'P2', category: 'structured-data', title: 'Missing rel="canonical"', detail: 'Without a canonical URL, mirrors and parameterised duplicates compete as separate pages.', evidence: 'no <link rel="canonical">', fix: `<link rel="canonical" href="${material.url}">` });
    }
    if (structured.og.count >= 4) sdPoints += 6;
    else if (structured.og.count >= 2) sdPoints += 3;
    else if (structured.og.count >= 1) sdPoints += 1;
    if (structured.og.count < 4) {
        const missing = (['title', 'description', 'image', 'url'] as const).filter((k) => !structured.og[k]);
        findings.push({ id: 'SD-OG-INCOMPLETE', priority: 'P1', category: 'structured-data', title: `OpenGraph is incomplete (${structured.og.count}/6 properties)`, detail: `Missing: ${missing.map((m) => `og:${m}`).join(', ')}. OpenGraph is what chat apps and AI crawlers read for titles, summaries and images.`, evidence: `og:title=${structured.og.title ? 'yes' : 'no'}, og:description=${structured.og.description ? 'yes' : 'no'}, og:image=${structured.og.image ? 'yes' : 'no'}, og:url=${structured.og.url ? 'yes' : 'no'}`, fix: `<meta property="og:title" content="${structured.title ?? host}">\n<meta property="og:description" content="${structured.metaDescription ?? 'One-sentence description.'}">\n<meta property="og:image" content="${siteUrl(material.url, '/og-image.png')}">\n<meta property="og:url" content="${material.url}">` });
    }
    if (structured.jsonLd.parseErrors > 0) {
        findings.push({ id: 'SD-JSONLD-INVALID', priority: 'P1', category: 'structured-data', title: `${structured.jsonLd.parseErrors} JSON-LD block(s) are not valid JSON`, detail: 'Invalid JSON-LD is ignored by every consumer.', evidence: `script[type="application/ld+json"] × ${structured.jsonLd.blocks}, ${structured.jsonLd.parseErrors} parse error(s)`, fix: '<script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"' + host + '"}</script>' });
    }
    if (structured.jsonLd.targetTypes.length > 0) sdPoints += 8;
    else if (structured.jsonLd.types.length > 0) {
        sdPoints += 4;
        findings.push({ id: 'SD-JSONLD-NO-TARGET-TYPES', priority: 'P2', category: 'structured-data', title: `JSON-LD types present (${structured.jsonLd.types.join(', ')}) but none of Organization / SoftwareApplication / FAQPage / Product / Article`, detail: 'Those five types carry the facts (brand, features, price, questions, authorship) that AI engines quote.', evidence: `types: ${structured.jsonLd.types.join(', ')}`, fix: `<script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"${structured.og.siteName ?? host}","url":"${material.url}","description":"${structured.metaDescription ?? ''}"}</script>` });
    } else {
        findings.push({ id: 'SD-JSONLD-MISSING', priority: 'P1', category: 'structured-data', title: 'No JSON-LD structured data', detail: 'Schema.org JSON-LD lets models extract facts (brand, product, FAQs, prices) without guessing from prose.', evidence: 'no script[type="application/ld+json"]', fix: `<script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"${structured.og.siteName ?? host}","url":"${material.url}","description":"${structured.metaDescription ?? ''}"}</script>` });
    }
    if (structured.robotsMeta.some((r) => r === 'noindex' || r === 'none')) {
        findings.push({ id: 'SD-NOINDEX', priority: 'P0', category: 'structured-data', title: 'Page is noindex — search and AI crawlers will drop it', detail: 'A noindex directive tells every compliant crawler to remove the page from search and answer indexes.', evidence: `<meta name="robots" content="${structured.robotsMeta.join(', ')}">`, fix: '<meta name="robots" content="index, follow, max-image-preview:large">' });
    }

    // ── semantic / extractability ──────────────────────────────────────────────────────────────────────────
    let semPoints = 0;
    if (structured.semantic.hasMain || structured.semantic.hasArticle) semPoints += 5;
    else {
        findings.push({ id: 'SEM-NO-MAIN', priority: 'P2', category: 'semantic', title: 'No <main> or <article> landmark — crawlers cannot separate content from navigation', detail: 'Models weight landmark content higher than header/footer chrome; a landmark also fixes WCAG 2.4.1.', evidence: 'no <main> and no <article>', fix: `<main id="main">\n  ${structured.semantic.headingOutline[0] ?? '<h1>Page heading</h1>'}\n  …primary content…\n</main>` });
    }
    if (structured.semantic.lang) semPoints += 3;
    else {
        findings.push({ id: 'SEM-NO-LANG', priority: 'P1', category: 'semantic', title: 'Missing <html lang>', detail: 'Language declaration drives pronunciation, translation and tokenisation in AI pipelines (WCAG 3.1.1).', evidence: '<html> has no lang attribute', fix: '<html lang="en">' });
    }
    const ratio = structured.semantic.textToHtmlRatio;
    if (ratio >= 0.15) semPoints += 4;
    else if (ratio >= 0.08) semPoints += 2;
    if (ratio < 0.15) {
        findings.push({ id: 'SEM-THIN-CONTENT', priority: 'P2', category: 'semantic', title: `Low text-to-HTML ratio (${(ratio * 100).toFixed(1)}%) — little extractable content`, detail: 'Pages dominated by markup, scripts or tracking pixels give crawlers thin text to quote. Server-render the main copy.', evidence: `${structured.semantic.wordCount} words in ${(material.html ?? '').length} bytes of HTML`, fix: 'Server-render the primary copy (headings, paragraphs, FAQ answers) instead of injecting it client-side.' });
    }
    if (structured.semantic.h1Count === 1) semPoints += 3;
    else if (structured.semantic.h1Count >= 1) semPoints += 1;
    if (structured.semantic.h1Count === 0) {
        findings.push({ id: 'SEM-NO-H1', priority: 'P1', category: 'semantic', title: 'Missing <h1> — no top-level heading to anchor the topic', detail: 'The h1 is the strongest on-page signal of what the page is about (WCAG 1.3.1 / 2.4.6).', evidence: 'no <h1>', fix: `<h1>${structured.title ?? host}</h1>` });
    } else if (structured.semantic.h1Count > 1) {
        findings.push({ id: 'SEM-MULTI-H1', priority: 'P2', category: 'semantic', title: `${structured.semantic.h1Count} <h1> elements — use one per page`, detail: 'Multiple h1s blur the page topic for crawlers and screen-reader users.', evidence: structured.semantic.headingOutline.filter((h) => h.startsWith('H1')).join(' | '), fix: 'Keep one <h1>; demote the others to <h2>.' });
    }
    if (structured.images.missingAlt > 0) {
        findings.push({ id: 'SEM-IMG-NO-ALT', priority: 'P2', category: 'semantic', title: `${structured.images.missingAlt} of ${structured.images.total} images lack alt text`, detail: 'Alt text is the only description crawlers and screen readers get for an image (WCAG 1.1.1).', evidence: `${structured.images.missingAlt} <img> without alt`, fix: '<img src="product-dashboard.png" alt="Dashboard showing revenue by region">' });
    }
    if (material.mode === 'live' && !material.html) {
        findings.push({ id: 'PAGE-FETCH-FAILED', priority: 'P0', category: 'semantic', title: `Page could not be fetched (HTTP ${material.pageStatus ?? 'n/a'})`, detail: material.pageError ?? 'fetch failed', evidence: `${material.url} → ${material.pageError ?? 'error'}`, fix: 'Check the URL, status code and Content-Type (must be text/html).' });
    }

    const rawPoints = crawlerPoints + llmsPoints + sdPoints + semPoints;
    const coverageMax = (material.robotsStatus === 'not-provided' ? 0 : 30) + (material.llmsStatus === 'not-provided' ? 0 : 25) + 30 + 15;
    const geoScore = coverageMax > 0 ? Math.round((rawPoints / coverageMax) * 100) : 0;
    const priorityOrder: Record<GeoFinding['priority'], number> = { P0: 0, P1: 1, P2: 2 };
    findings.sort((a, b) => priorityOrder[a.priority] - priorityOrder[b.priority] || a.id.localeCompare(b.id));

    return {
        target: {
            url: material.url,
            host,
            mode: material.mode,
            fetchedAt: material.fetchedAt,
            pageStatus: material.pageStatus,
            pageTitle: structured.title,
            bytes: Buffer.byteLength(material.html ?? '', 'utf8'),
        },
        geoScore,
        grade: gradeFromScore(geoScore),
        scoreBreakdown: { crawlers: crawlerPoints, llmsTxt: llmsPoints, structuredData: sdPoints, semantic: semPoints, coverageMax },
        robots: {
            status: material.robotsStatus,
            httpStatus: material.robotsHttpStatus,
            url: siteUrl(material.url, '/robots.txt'),
            groupCount: parsed.groups.length,
            sitemaps: parsed.sitemaps,
            wildcardDisallowRoot: parsed.wildcardDisallowRoot,
            warnings: parsed.warnings,
        },
        crawlerMatrix: matrix.map(toCrawlerDto),
        crawlerSummary,
        llmsTxt: {
            present: llmsPresent,
            status: material.llmsStatus,
            url: siteUrl(material.url, '/llms.txt'),
            httpStatus: material.llmsHttpStatus,
            bytes: Buffer.byteLength(material.llmsTxt ?? '', 'utf8'),
            h1: llmsAnalysis.h1,
            h1Count: llmsAnalysis.h1Count,
            summary: llmsAnalysis.summary,
            sections: llmsAnalysis.sections.map((s) => ({ heading: s.heading, optional: s.optional, linkCount: s.links.length })),
            topLevelLinkCount: llmsAnalysis.topLevelLinks.length,
            totalLinks: llmsAnalysis.totalLinks,
            describedLinks: llmsAnalysis.describedLinks,
            specIssues: llmsPresent ? llmsAnalysis.specIssues : [],
            compliant: llmsPresent && llmsAnalysis.compliant,
            grade: llmsPresent ? llmsAnalysis.grade : 'F',
            points: llmsPoints,
        },
        llmsFullTxt: llmsFull,
        structuredData: structured,
        findings,
        checked: { crawlers: AI_CRAWLERS.length, crawlerTokens: AI_CRAWLERS.map((c) => c.token), llmsTxtSpec: 'llmstxt.org', rulesVerifiedOn: RULES_VERIFIED_ON },
        billing: { mode: 'dry-run', chargedUsd: null, wouldChargeUsd: 0, events: [] },
    };
}

function toCrawlerDto(verdict: CrawlerVerdict): CrawlerVerdictDto {
    return {
        crawler: verdict.crawler,
        vendor: verdict.vendor,
        role: verdict.role,
        allowed: verdict.allowed,
        basis: verdict.basis,
        group: verdict.group,
        matchedRule: verdict.matchedRule,
        isSearchCrawler: verdict.isSearchCrawler,
        accidentalSearchBlock: verdict.accidentalSearchBlock,
    };
}

export function safeHost(url: string): string {
    try {
        return new URL(url).host;
    } catch {
        return url;
    }
}

function slug(value: string): string {
    return value.toUpperCase().replace(/[^A-Z0-9]+/g, '-');
}
