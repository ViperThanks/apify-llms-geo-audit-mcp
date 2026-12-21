/**
 * Zod contracts for the three MCP tools. Input schemas become the tool's JSON Schema (what agents read to
 * pick the tool); output schemas validate the `structuredContent` returned by every call.
 */

import { z } from 'zod';

export const GRADES = ['A', 'B', 'C', 'D', 'F'] as const;
export const PRIORITIES = ['P0', 'P1', 'P2'] as const;
export const IMPACTS = ['critical', 'serious', 'moderate'] as const;
export const CRAWLER_ROLES = ['search', 'training', 'user-fetch', 'browse', 'opt-out-control'] as const;

const BillingEventSchema = z.object({
    eventName: z.string(),
    count: z.number().int(),
    chargedCount: z.number().int(),
    eventPriceUsd: z.number().nullable(),
});

export const BillingSchema = z.object({
    mode: z.enum(['apify', 'dry-run']),
    /** 实际扣费金额；dry-run 模式恒为 null（未发生真实扣费）。 */
    chargedUsd: z.number().nullable(),
    /** 按事件单价计算的名义金额：dry-run 时表示「若在 Apify 上会扣多少」，不改变 chargedUsd 口径。 */
    wouldChargeUsd: z.number(),
    events: z.array(BillingEventSchema),
});

export type Billing = z.infer<typeof BillingSchema>;

const TimeoutSchema = z.number().int().positive().max(30_000).optional().describe('Per-request timeout for live fetches (ms). Default 8000.');
const MaxBytesSchema = z.number().int().positive().max(10_485_760).optional().describe('Response size cap in bytes. Default 1 MiB.');

// ── audit_geo_ai_readiness ────────────────────────────────────────────────────────────────────────────────

export const AuditGeoInputSchema = z
    .object({
        url: z.string().optional().describe('Live mode: absolute http(s) URL of the page to audit. Fetched with SSRF guard, 8 s timeout and 1 MiB cap; robots.txt, /llms.txt and /llms-full.txt are fetched from the same origin.'),
        baseUrl: z.string().optional().describe('Offline mode: base URL the supplied html belongs to (used for the robots/llms.txt URLs and canonical checks).'),
        html: z.string().optional().describe('Offline mode: raw HTML of the page.'),
        robotsTxt: z.string().nullable().optional().describe('Offline mode: robots.txt content (omit or null = not available).'),
        llmsTxt: z.string().nullable().optional().describe('Offline mode: /llms.txt content (omit or null = not available).'),
        llmsFullTxt: z.string().nullable().optional().describe('Offline mode: /llms-full.txt content (omit or null = not available).'),
        timeoutMs: TimeoutSchema,
        maxBytes: MaxBytesSchema,
    })
    .superRefine((value, ctx) => {
        const hasUrl = typeof value.url === 'string' && value.url.trim().length > 0;
        const hasHtml = typeof value.html === 'string' && value.html.trim().length > 0;
        const hasBase = typeof value.baseUrl === 'string' && value.baseUrl.trim().length > 0;
        if (!hasUrl && !hasHtml) ctx.addIssue({ code: 'custom', message: 'Provide either url (live fetch) or baseUrl + html (offline).', path: ['url'] });
        else if (!hasUrl && !hasBase) ctx.addIssue({ code: 'custom', message: 'Offline mode needs baseUrl alongside html.', path: ['baseUrl'] });
        else if (hasUrl && hasHtml) ctx.addIssue({ code: 'custom', message: 'Provide only one mode: url (live) or html (offline).', path: ['html'] });
    });

export type AuditGeoInput = z.infer<typeof AuditGeoInputSchema>;

export const CrawlerVerdictSchema = z.object({
    crawler: z.string(),
    vendor: z.string(),
    role: z.enum(CRAWLER_ROLES),
    allowed: z.boolean(),
    basis: z.enum(['explicit-allow', 'explicit-disallow', 'wildcard-allow', 'wildcard-disallow', 'no-rule', 'empty-group']),
    group: z.enum(['explicit', 'wildcard', 'none']),
    matchedRule: z.string().nullable(),
    isSearchCrawler: z.boolean(),
    accidentalSearchBlock: z.boolean(),
});
export type CrawlerVerdictDto = z.infer<typeof CrawlerVerdictSchema>;

export const FindingSchema = z.object({
    id: z.string(),
    priority: z.enum(PRIORITIES),
    category: z.enum(['robots', 'llms-txt', 'structured-data', 'semantic']),
    title: z.string(),
    detail: z.string(),
    evidence: z.string(),
    fix: z.string(),
});
export type GeoFinding = z.infer<typeof FindingSchema>;

export const AuditGeoOutputSchema = z.object({
    target: z.object({
        url: z.string(),
        host: z.string(),
        mode: z.enum(['live', 'offline']),
        fetchedAt: z.string().nullable(),
        pageStatus: z.number().int().nullable(),
        pageTitle: z.string().nullable(),
        bytes: z.number().int(),
    }),
    geoScore: z.number().min(0).max(100),
    grade: z.enum(GRADES),
    scoreBreakdown: z.object({ crawlers: z.number(), llmsTxt: z.number(), structuredData: z.number(), semantic: z.number(), coverageMax: z.number().int().describe('Maximum attainable points given the supplied inputs (robots/llms.txt not supplied offline are excluded from scoring)') }),
    robots: z.object({
        status: z.enum(['ok', 'missing', 'not-provided', 'error']),
        httpStatus: z.number().int().nullable(),
        url: z.string().nullable(),
        groupCount: z.number().int(),
        sitemaps: z.array(z.string()),
        wildcardDisallowRoot: z.boolean(),
        warnings: z.array(z.string()),
    }),
    crawlerMatrix: z.array(CrawlerVerdictSchema),
    // 未知口径：robots 状态非 ok 时 allowed/blocked 归零，unknown 记录未评估的爬虫数量（不让未知策略表现为 12/12）。
    crawlerSummary: z.object({ allowed: z.number().int(), blocked: z.number().int(), accidentalSearchBlocks: z.number().int(), blockedTokens: z.array(z.string()), unknown: z.number().int() }),
    llmsTxt: z.object({
        present: z.boolean(),
        status: z.enum(['present', 'missing', 'not-provided', 'error']),
        url: z.string().nullable(),
        httpStatus: z.number().int().nullable(),
        bytes: z.number().int(),
        h1: z.string().nullable(),
        h1Count: z.number().int(),
        summary: z.string().nullable(),
        sections: z.array(z.object({ heading: z.string(), optional: z.boolean(), linkCount: z.number().int() })),
        topLevelLinkCount: z.number().int(),
        totalLinks: z.number().int(),
        describedLinks: z.number().int(),
        specIssues: z.array(z.string()),
        compliant: z.boolean(),
        grade: z.enum(GRADES),
        points: z.number(),
    }),
    llmsFullTxt: z.object({
        present: z.boolean(),
        url: z.string().nullable(),
        httpStatus: z.number().int().nullable(),
        bytes: z.number().int(),
        h1: z.string().nullable(),
        isMarkdown: z.boolean(),
    }),
    structuredData: z.object({
        title: z.string().nullable(),
        titleLength: z.number().int(),
        metaDescription: z.string().nullable(),
        descriptionLength: z.number().int(),
        canonical: z.string().nullable(),
        canonicalIsSelf: z.boolean(),
        robotsMeta: z.array(z.string()),
        og: z.object({
            title: z.string().nullable(),
            description: z.string().nullable(),
            image: z.string().nullable(),
            url: z.string().nullable(),
            siteName: z.string().nullable(),
            type: z.string().nullable(),
            count: z.number().int(),
        }),
        jsonLd: z.object({ types: z.array(z.string()), targetTypes: z.array(z.string()), blocks: z.number().int(), parseErrors: z.number().int(), contexts: z.array(z.string()) }),
        semantic: z.object({
            hasMain: z.boolean(),
            hasArticle: z.boolean(),
            hasNav: z.boolean(),
            hasHeader: z.boolean(),
            hasFooter: z.boolean(),
            lang: z.string().nullable(),
            h1Count: z.number().int(),
            headingOutline: z.array(z.string()),
            wordCount: z.number().int(),
            textToHtmlRatio: z.number(),
        }),
        links: z.object({ total: z.number().int(), internal: z.number().int(), external: z.number().int(), withoutText: z.number().int() }),
        images: z.object({ total: z.number().int(), missingAlt: z.number().int() }),
    }),
    findings: z.array(FindingSchema),
    checked: z.object({ crawlers: z.number().int(), crawlerTokens: z.array(z.string()), llmsTxtSpec: z.string(), rulesVerifiedOn: z.string() }),
    billing: BillingSchema,
});

export type AuditGeoOutput = z.infer<typeof AuditGeoOutputSchema>;

// ── quickcheck_wcag22_html ────────────────────────────────────────────────────────────────────────────────

export const QuickcheckInputSchema = z
    .object({
        html: z.string().optional().describe('Raw HTML to check (preferred: deterministic, offline).'),
        url: z.string().optional().describe('Absolute http(s) URL: fetched live (SSRF-guarded, 8 s timeout, 1 MiB cap) when html is omitted; when html is also given it only labels the report.'),
        includePassed: z.boolean().optional().default(true).describe('List the rules that passed (default true).'),
        timeoutMs: TimeoutSchema,
        maxBytes: MaxBytesSchema,
    })
    .superRefine((value, ctx) => {
        const hasUrl = typeof value.url === 'string' && value.url.trim().length > 0;
        const hasHtml = typeof value.html === 'string' && value.html.trim().length > 0;
        if (!hasUrl && !hasHtml) ctx.addIssue({ code: 'custom', message: 'Provide html or url.', path: ['html'] });
    });

export type QuickcheckInput = z.infer<typeof QuickcheckInputSchema>;

export const WcagViolationSchema = z.object({
    ruleId: z.string(),
    ruleName: z.string(),
    criterion: z.string(),
    criterionTitle: z.string(),
    level: z.enum(['A', 'AA']),
    impact: z.enum(IMPACTS),
    message: z.string(),
    selector: z.string(),
    line: z.number().int().nullable(),
    snippet: z.string(),
    patch: z.object({ before: z.string(), after: z.string(), note: z.string() }),
});
export type WcagViolationDto = z.infer<typeof WcagViolationSchema>;

export const WcagQuickcheckOutputSchema = z.object({
    target: z.object({ url: z.string().nullable(), mode: z.enum(['html', 'live']), pageTitle: z.string().nullable(), bytes: z.number().int() }),
    wcagQuickScore: z.number().min(0).max(100),
    summary: z.object({
        critical: z.number().int(),
        serious: z.number().int(),
        moderate: z.number().int(),
        violations: z.number().int(),
        rulesTriggered: z.number().int(),
        rulesChecked: z.number().int(),
    }),
    /** 明细列表；超过每规则 200 / 总量 500 上限时被截断，完整计数见 summary 与 totalCount。 */
    violations: z.array(WcagViolationSchema),
    passedRules: z.array(z.object({ ruleId: z.string(), ruleName: z.string(), criterion: z.string() })),
    /** violations 是否因输出上限被截断。 */
    truncated: z.boolean(),
    /** 截断前的违规总数。 */
    totalCount: z.number().int(),
    disclaimer: z.string(),
    billing: BillingSchema,
});

export type WcagQuickcheckOutput = z.infer<typeof WcagQuickcheckOutputSchema>;

// ── generate_llms_txt_and_teaser ──────────────────────────────────────────────────────────────────────────

export const GenerateInputSchema = z
    .object({
        url: z.string().optional().describe('Live mode: absolute http(s) URL; the page, robots.txt and llms.txt are fetched (SSRF-guarded).'),
        baseUrl: z.string().optional().describe('Offline mode: base URL for resolving relative links in html.'),
        html: z.string().optional().describe('Offline mode: raw HTML of the page (nav and anchor links are extracted from it).'),
        robotsTxt: z.string().nullable().optional().describe('Offline mode: robots.txt content.'),
        llmsTxt: z.string().nullable().optional().describe('Offline mode: existing /llms.txt content (graded and compared).'),
        brandName: z.string().optional().describe('Override the brand name used as the H1.'),
        tagline: z.string().optional().describe('Override the one-sentence summary.'),
        timeoutMs: TimeoutSchema,
        maxBytes: MaxBytesSchema,
    })
    .superRefine((value, ctx) => {
        const hasUrl = typeof value.url === 'string' && value.url.trim().length > 0;
        const hasHtml = typeof value.html === 'string' && value.html.trim().length > 0;
        const hasBase = typeof value.baseUrl === 'string' && value.baseUrl.trim().length > 0;
        if (!hasUrl && !hasHtml) ctx.addIssue({ code: 'custom', message: 'Provide either url (live fetch) or html (offline).', path: ['url'] });
        else if (!hasUrl && !hasBase) ctx.addIssue({ code: 'custom', message: 'Offline mode needs baseUrl alongside html.', path: ['baseUrl'] });
        else if (hasUrl && hasHtml) ctx.addIssue({ code: 'custom', message: 'Provide only one mode: url (live) or html (offline).', path: ['html'] });
    });

export type GenerateInput = z.infer<typeof GenerateInputSchema>;

export const RedFlagSchema = z.object({
    rank: z.number().int(),
    source: z.enum(['GEO', 'WCAG']),
    priority: z.string(),
    title: z.string(),
    evidence: z.string(),
    fix: z.string(),
});
export type RedFlag = z.infer<typeof RedFlagSchema>;

export const GenerateOutputSchema = z.object({
    target: z.object({ url: z.string(), host: z.string(), mode: z.enum(['live', 'offline']) }),
    llmsTxtFileName: z.string(),
    llmsTxt: z.string(),
    extracted: z.object({
        title: z.string(),
        summary: z.string(),
        brandName: z.string(),
        linkCount: z.number().int(),
        categories: z.array(
            z.object({
                name: z.string(),
                optional: z.boolean(),
                links: z.array(z.object({ label: z.string(), href: z.string(), description: z.string().nullable() })),
            }),
        ),
    }),
    existingLlmsTxt: z.object({ present: z.boolean(), compliant: z.boolean(), grade: z.enum(GRADES).nullable() }),
    scores: z.object({
        geoScore: z.number(),
        geoGrade: z.enum(GRADES),
        wcagScore: z.number(),
        crawlersAllowed: z.number().int(),
        crawlersChecked: z.number().int(),
        critical: z.number().int(),
        serious: z.number().int(),
        moderate: z.number().int(),
    }),
    topRedFlags: z.array(RedFlagSchema),
    teaser: z.string(),
    disclaimer: z.string(),
    billing: BillingSchema,
});

export type GenerateOutput = z.infer<typeof GenerateOutputSchema>;
