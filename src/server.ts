/**
 * MCP server factory: three high-value, agent-friendly tools with strict Zod schemas.
 *
 *   1. audit_geo_ai_readiness       — robots.txt AI-crawler matrix + llms.txt compliance + structured data
 *   2. quickcheck_wcag22_html       — 15-rule WCAG 2.2 AA static HTML quick-check with copy-paste patches
 *   3. generate_llms_txt_and_teaser — spec-compliant /llms.txt draft + one-page B2B teaser audit card
 *
 * Every tool call is metered (Pay-Per-Event) before the work runs; a failed charge returns an error result.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { auditGeoAiReadiness } from './geo/audit.js';
import { runWcagQuickcheck } from './wcag/quickcheck.js';
import { generateLlmsTxtAndTeaser } from './generator/index.js';
import { createPpeMeter, PPE_EVENTS, type ChargeOutcome, type PpeMeter } from './billing/ppe.js';
import { AuditGeoInputSchema, AuditGeoOutputSchema, GenerateInputSchema, GenerateOutputSchema, QuickcheckInputSchema, WcagQuickcheckOutputSchema, type AuditGeoOutput, type Billing, type GenerateOutput, type WcagQuickcheckOutput } from './schemas.js';
import { createSafeFetcher, type SafeFetcher } from './net/safe-fetch.js';
import { PACKAGE_VERSION, SERVER_NAME } from './version.js';
import { logger } from './log.js';

export const TOOL_NAMES = {
    geo: 'audit_geo_ai_readiness',
    wcag: 'quickcheck_wcag22_html',
    generate: 'generate_llms_txt_and_teaser',
} as const;

export const TOOL_DESCRIPTIONS = {
    [TOOL_NAMES.geo]:
        'Audit one page for GEO (generative engine optimization) and AI-search citation readiness: fetches the page, robots.txt, /llms.txt and /llms-full.txt with an SSRF guard (or accepts offline fixtures {baseUrl, html, robotsTxt, llmsTxt}), ' +
        'parses robots.txt for 12 AI crawlers (GPTBot, OAI-SearchBot, ChatGPT-User, ClaudeBot, Claude-SearchBot, anthropic-ai, PerplexityBot, Google-Extended, Applebot-Extended, CCBot, Bytespider, Meta-ExternalAgent) distinguishing wildcard * blocks from explicit allow/disallow and flagging accidental search-crawler blocks, ' +
        'grades /llms.txt against the llmstxt.org spec (H1, blockquote summary, H2 link sections), and checks extractability: <title>, meta description, canonical, OpenGraph, JSON-LD (Organization, SoftwareApplication, FAQPage, Product, Article), <main>/<article> landmarks and text-to-HTML ratio. ' +
        'Returns geoScore 0-100, grade A-F, crawlerMatrix[], llmsTxtStatus, structuredData and prioritised findings (P0/P1/P2) with concrete fix snippets. ' +
        "Input: {\"url\": \"https://example.com\"} or {\"baseUrl\": \"https://example.com\", \"html\": \"<html>…\", \"robotsTxt\": \"User-agent: *\\nDisallow: /\", \"llmsTxt\": \"# …\"}. " +
        "Use for 'why is my site not cited by ChatGPT/Perplexity', 'is GPTBot blocked', 'do I have an llms.txt', 'AI search readiness of this page'.",
    [TOOL_NAMES.wcag]:
        'Run a deterministic WCAG 2.2 AA static HTML accessibility quick-check (15 rules mapped to exact Success Criteria: 1.1.1 alt text, 1.3.1 headings/tables/labels, 1.4.2 autoplay, 1.4.4 viewport zoom, 2.1.1 keyboard, 2.4.1 bypass blocks, 2.4.2 page titled, 2.4.3 focus order, 2.4.4 link purpose, 2.4.6 headings, 3.1.1 language, 3.3.2 labels, 4.1.2 name/role/value). ' +
        'Flags missing/invalid <html lang>, missing <title>, user-scalable=no or maximum-scale<2, images without alt or filename-as-alt (IMG_1234.jpg), unlabeled form controls, empty links / icon-only buttons, positive tabindex, clickable div/span without role=button and keyboard support, missing <main> or skip link, missing h1 or skipped heading levels, iframes without title, duplicate ids, "click here"/"read more" link text, tables without th/caption, and autoplaying media without muted/controls. ' +
        'Returns wcagQuickScore 0-100, summary {critical, serious, moderate}, and violations[] each with criterion, CSS selector, line number, snippet and an exact copy-paste HTML patch (before → after). ' +
        'Input: {"html": "<!doctype html>…"} or {"url": "https://example.com"} (SSRF-guarded fetch). Complements — does not replace — manual keyboard and screen-reader testing; ideal first pass for EAA / EN 301 549 work. ' +
        "Use for 'WCAG 2.2 AA quick check of this page', 'what a11y issues does this HTML have', 'fix form labels and alt text', 'EAA accessibility audit starting point'.",
    [TOOL_NAMES.generate]:
        'Generate two deliverables from one page: (1) a ready-to-deploy /llms.txt draft following the llmstxt.org specification — H1 title, blockquote summary, and H2 sections (Docs, Pricing, Product, Blog, About, Legal) with categorized links auto-extracted from the HTML navigation and anchors, each with a description; ' +
        '(2) a one-page English B2B Teaser Audit Card in Markdown with the top 3 evidence-backed GEO + WCAG red flags found on the page (score table, evidence, fix snippets) — suitable for ethical, evidence-based cold outreach or audit proposals. ' +
        'Runs the internal GEO + WCAG analyzers on the same input, so the card and the draft are consistent and deterministic. ' +
        'Input: {"url": "https://example.com"} (SSRF-guarded live fetch) or {"baseUrl": "https://example.com", "html": "<html>…", "robotsTxt": "...", "llmsTxt": "..."} plus optional brandName and tagline overrides. ' +
        "Use for 'write an llms.txt for my site', 'draft a teaser audit card for this prospect', 'what are the three biggest AI-visibility and accessibility problems on this page'.",
} as const;

export interface ServerDependencies {
    meter: PpeMeter;
    /** Overrides for the outbound HTTP client (timeouts, size caps, injected fetch for tests). */
    fetchOptions?: Parameters<typeof createSafeFetcher>[0];
    fetcherDeps?: Parameters<typeof createSafeFetcher>[1];
}

export function createMcpServer(deps: ServerDependencies): McpServer {
    const fetcher: SafeFetcher = createSafeFetcher(deps.fetchOptions ?? {}, deps.fetcherDeps ?? {});

    const server = new McpServer(
        { name: SERVER_NAME, version: PACKAGE_VERSION },
        {
            capabilities: { tools: {} },
            instructions:
                'GEO (AI-search citation readiness) + WCAG 2.2 AA quick-audit toolkit. Start with audit_geo_ai_readiness on a URL (or offline {baseUrl, html, robotsTxt, llmsTxt}); ' +
                'use quickcheck_wcag22_html on raw HTML for 15 deterministic accessibility rules with copy-paste patches; ' +
                'use generate_llms_txt_and_teaser to produce a spec-compliant /llms.txt draft and a one-page B2B teaser card. Results are deterministic JSON in structuredContent.',
        },
    );

    /**
     * 构造工具结果里的 billing 块（2026-12 R1 S9）：
     * chargedUsd 只表示真实扣费（apify 模式且全部成功），dry-run 恒为 null；
     * wouldChargeUsd 才是按单价计算的名义金额，避免把「未扣费」读成「已扣 $0.02」。
     */
    const billingBlock = (outcomes: ChargeOutcome[]): Billing => {
        const mode = outcomes[0]?.mode ?? 'dry-run';
        const nominalUsd = round4(outcomes.reduce((sum, o) => sum + o.chargedCount * (o.eventPriceUsd ?? 0), 0));
        const allOk = outcomes.every((o) => o.ok);
        return {
            mode,
            chargedUsd: mode === 'apify' && allOk ? nominalUsd : null,
            wouldChargeUsd: nominalUsd,
            events: outcomes.map((o) => ({ eventName: o.eventName, count: o.count, chargedCount: o.chargedCount, eventPriceUsd: o.eventPriceUsd })),
        };
    };

    const billingFailure = (outcome: ChargeOutcome): CallToolResult => ({
        isError: true,
        content: [
            {
                type: 'text',
                text: `Billing failed for event "${outcome.eventName}" (${outcome.mode}): ${outcome.error ?? 'charge was not accepted'}. The tool call was not executed; check the Actor's pay-per-event configuration and the caller's budget.`,
            },
        ],
    });

    /** 文本摘要中的计费行：dry-run 显示 no charge + would charge，不再把名义金额写成已扣费。 */
    const textSummary = (kind: string, lines: string[], billing: Billing): string => `${kind}\n${lines.join('\n')}\nBilling: ${billing.mode}${billing.chargedUsd !== null ? ` ($${billing.chargedUsd.toFixed(2)})` : ` (no charge; would charge $${billing.wouldChargeUsd.toFixed(2)})`}`;

    // ── 1. audit_geo_ai_readiness ────────────────────────────────────────────────────────────────────────
    server.registerTool(
        TOOL_NAMES.geo,
        {
            title: 'GEO / AI-search readiness audit (llms.txt, robots.txt AI crawlers, structured data)',
            description: TOOL_DESCRIPTIONS[TOOL_NAMES.geo],
            inputSchema: AuditGeoInputSchema,
            outputSchema: AuditGeoOutputSchema,
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        },
        async (args) => {
            const charge = await deps.meter.chargeEvent(PPE_EVENTS.geoAudit);
            if (!charge.ok) return billingFailure(charge);
            try {
                const output: AuditGeoOutput = { ...(await auditGeoAiReadiness(args, { fetcher })), billing: billingBlock([charge]) };
                return { structuredContent: output, content: [{ type: 'text', text: textSummary(`GEO audit for ${output.target.url} (${output.target.mode})`, summarizeGeo(output), output.billing) }] };
            } catch (error) {
                return toolError(error);
            }
        },
    );

    // ── 2. quickcheck_wcag22_html ────────────────────────────────────────────────────────────────────────
    server.registerTool(
        TOOL_NAMES.wcag,
        {
            title: 'WCAG 2.2 AA static HTML quick-check (15 rules, copy-paste patches)',
            description: TOOL_DESCRIPTIONS[TOOL_NAMES.wcag],
            inputSchema: QuickcheckInputSchema,
            outputSchema: WcagQuickcheckOutputSchema,
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        },
        async (args) => {
            const charge = await deps.meter.chargeEvent(PPE_EVENTS.wcagQuickcheck);
            if (!charge.ok) return billingFailure(charge);
            try {
                let html = args.html;
                let url: string | null = args.url ?? null;
                let mode: 'html' | 'live' = 'html';
                if (typeof html !== 'string' || !html.trim()) {
                    mode = 'live';
                    const page = await fetcher(args.url?.trim() ?? '', { accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5', timeoutMs: args.timeoutMs, maxBytes: args.maxBytes });
                    if (!page.ok) throw new FetchRejectedError(page.error ?? 'page could not be fetched', page.errorCode, page.status, page.url);
                    html = page.text;
                    url = page.url;
                }
                const result = await runWcagQuickcheck(html, { url, mode, includePassed: args.includePassed ?? true });
                const output: WcagQuickcheckOutput = { ...result, billing: billingBlock([charge]) };
                return { structuredContent: output, content: [{ type: 'text', text: textSummary(`WCAG 2.2 AA quick-check (${mode})`, summarizeWcag(output), output.billing) }] };
            } catch (error) {
                return toolError(error);
            }
        },
    );

    // ── 3. generate_llms_txt_and_teaser ────────────────────────────────────────────────────────────────────
    server.registerTool(
        TOOL_NAMES.generate,
        {
            title: 'Generate /llms.txt draft + B2B teaser audit card',
            description: TOOL_DESCRIPTIONS[TOOL_NAMES.generate],
            inputSchema: GenerateInputSchema,
            outputSchema: GenerateOutputSchema,
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
        },
        async (args) => {
            const charge = await deps.meter.chargeEvent(PPE_EVENTS.llmsTeaser);
            if (!charge.ok) return billingFailure(charge);
            try {
                const result = await generateLlmsTxtAndTeaser(args, { fetcher });
                const output: GenerateOutput = { ...result, billing: billingBlock([charge]) };
                return { structuredContent: output, content: [{ type: 'text', text: output.teaser }] };
            } catch (error) {
                return toolError(error);
            }
        },
    );

    return server;
}

/** Convenience for entrypoints: a server wired with a meter created from the environment. */
export function createDefaultMcpServer(overrides: Partial<ServerDependencies> = {}): McpServer {
    const meter = overrides.meter ?? createPpeMeter();
    logger.info('mcp server created', { billingMode: meter.mode, billingLog: meter.logPath });
    return createMcpServer({ ...overrides, meter });
}

export class FetchRejectedError extends Error {
    readonly code: string | undefined;
    readonly status: number | null;
    constructor(message: string, code: string | undefined, status: number | null, url: string) {
        super(`Fetch failed for ${url || 'the requested URL'}: ${message}`);
        this.name = 'FetchRejectedError';
        this.code = code;
        this.status = status;
    }
}

function toolError(error: unknown): CallToolResult {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn('tool call failed', { error: message });
    return {
        isError: true,
        content: [
            {
                type: 'text',
                text: `Tool call failed: ${message}. Only public http(s) URLs are fetched (loopback, private and link-local addresses are blocked); pass raw html for offline analysis instead.`,
            },
        ],
    };
}

/** GEO 工具文本摘要：robots 非 ok 时明确标注策略未知，不输出 12/12 已允许。 */
function summarizeGeo(output: AuditGeoOutput): string[] {
    const lines: string[] = [];
    lines.push(`GEO score: ${output.geoScore}/100 (grade ${output.grade}) — crawlers ${output.scoreBreakdown.crawlers}/30, llms.txt ${output.scoreBreakdown.llmsTxt}/25, structured data ${output.scoreBreakdown.structuredData}/30, semantic ${output.scoreBreakdown.semantic}/15.`);
    if (output.robots.status === 'ok') {
        lines.push(`robots.txt: ok — ${output.crawlerSummary.allowed} of ${output.checked.crawlers} AI crawlers allowed${output.crawlerSummary.blocked ? `, blocked: ${output.crawlerSummary.blockedTokens.join(', ')}` : ''}${output.crawlerSummary.accidentalSearchBlocks ? `; ${output.crawlerSummary.accidentalSearchBlocks} accidental search-crawler block(s)` : ''}.`);
    } else {
        lines.push(`robots.txt: ${output.robots.status} — crawler policy unknown (${output.crawlerSummary.unknown} crawlers not evaluated).`);
    }
    lines.push(`/llms.txt: ${output.llmsTxt.status}${output.llmsTxt.present ? ` (grade ${output.llmsTxt.grade}, compliant: ${output.llmsTxt.compliant}, ${output.llmsTxt.totalLinks} links in ${output.llmsTxt.sections.length} sections)` : ''} · /llms-full.txt: ${output.llmsFullTxt.present ? 'present' : 'absent'}.`);
    const sd = output.structuredData;
    lines.push(`Structured data: title ${sd.title ? 'yes' : 'no'}, meta description ${sd.metaDescription ? 'yes' : 'no'}, canonical ${sd.canonical ? 'yes' : 'no'}, OpenGraph ${sd.og.count}/6, JSON-LD types: ${sd.jsonLd.types.length ? sd.jsonLd.types.join(', ') : 'none'}; text/HTML ${(sd.semantic.textToHtmlRatio * 100).toFixed(1)}%, h1 count ${sd.semantic.h1Count}.`);
    for (const finding of output.findings) lines.push(`- [${finding.priority}/${finding.category}] ${finding.title} → ${finding.fix.split('\n')[0]}`);
    if (output.findings.length === 0) lines.push('- No findings: the page is in good shape for AI citations.');
    return lines;
}

/** WCAG 文本摘要：最多列 20 条，其余给出全量总数及截断提示。 */
function summarizeWcag(output: WcagQuickcheckOutput): string[] {
    const lines: string[] = [];
    lines.push(`WCAG quick score: ${output.wcagQuickScore}/100 — ${output.summary.critical} critical, ${output.summary.serious} serious, ${output.summary.moderate} moderate (${output.summary.violations} violations across ${output.summary.rulesTriggered} of ${output.summary.rulesChecked} rules).`);
    for (const violation of output.violations.slice(0, 20)) {
        lines.push(`- [${violation.impact.toUpperCase()} ${violation.criterion}] ${violation.message}${violation.line ? ` (line ${violation.line})` : ''} → ${violation.patch.after.replace(/\n/g, ' ⏎ ')}`);
    }
    if (output.totalCount > 20) {
        lines.push(`… ${output.totalCount - 20} more violation(s) in total${output.truncated ? ` (structuredContent keeps ${output.violations.length} of ${output.totalCount})` : ''}`);
    }
    lines.push(output.disclaimer);
    return lines;
}

function round4(n: number): number {
    return Math.round(n * 1e4) / 1e4;
}

export { EVENT_PRICES_USD } from './billing/ppe.js';
