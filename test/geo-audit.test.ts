import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditGeoAiReadiness, gradeFromScore } from '../dist/geo/audit.js';
import { analyzeStructuredData } from '../dist/geo/structured-data.js';
import { AuditGeoOutputSchema } from '../dist/schemas.js';
import { load } from 'cheerio';
import { createSafeFetcher, type SafeFetcherDeps } from '../dist/net/safe-fetch.js';
import { BASE_URL, LLMS_MALFORMED, LLMS_VALID, PAGE_BROKEN, PAGE_CLEAN, ROBOTS_AI_ALLOW, ROBOTS_WILDCARD_BLOCK } from './helpers.js';

test('offline audit of a GEO-complete page scores A with no P0/P1 findings and the full crawler matrix allowed', async () => {
    const output = await auditGeoAiReadiness({ baseUrl: BASE_URL, html: PAGE_CLEAN, robotsTxt: ROBOTS_AI_ALLOW, llmsTxt: LLMS_VALID, llmsFullTxt: '# Northwind full\n\ncontent\n' });
    assert.equal(output.target.mode, 'offline');
    assert.equal(output.target.url, BASE_URL);
    assert.equal(output.target.host, 'northwind.example');
    assert.equal(output.geoScore, 100);
    assert.equal(output.grade, 'A');
    assert.deepEqual(output.scoreBreakdown, { crawlers: 30, llmsTxt: 25, structuredData: 30, semantic: 15, coverageMax: 100 });
    assert.equal(output.crawlerMatrix.length, 12);
    assert.ok(output.crawlerMatrix.every((v) => v.allowed && !v.accidentalSearchBlock));
    assert.equal(output.crawlerSummary.allowed, 12);
    const byToken = Object.fromEntries(output.crawlerMatrix.map((v) => [v.crawler, v.basis]));
    assert.equal(byToken['OAI-SearchBot'], 'explicit-allow');
    assert.equal(byToken['PerplexityBot'], 'explicit-allow', 'Disallow: with an empty value is an explicit allow');
    assert.equal(byToken['GPTBot'], 'explicit-allow');
    assert.equal(byToken['CCBot'], 'wildcard-allow');
    assert.equal(output.robots.status, 'ok');
    assert.equal(output.robots.groupCount, 6);
    assert.deepEqual(output.robots.sitemaps, ['https://northwind.example/sitemap.xml']);
    assert.equal(output.llmsTxt.present, true);
    assert.equal(output.llmsTxt.compliant, true);
    assert.equal(output.llmsTxt.grade, 'A');
    assert.equal(output.llmsTxt.url, 'https://northwind.example/llms.txt');
    assert.equal(output.llmsFullTxt.present, true);
    assert.equal(output.structuredData.title, 'Northwind Analytics — Real-time product analytics for SaaS teams');
    assert.equal(output.structuredData.canonicalIsSelf, true);
    assert.equal(output.structuredData.og.count, 6);
    assert.deepEqual(output.structuredData.jsonLd.targetTypes, ['Organization', 'FAQPage']);
    assert.equal(output.structuredData.semantic.hasMain, true);
    assert.equal(output.structuredData.semantic.lang, 'en');
    assert.equal(output.structuredData.semantic.h1Count, 1);
    assert.ok(output.structuredData.semantic.textToHtmlRatio >= 0.15);
    assert.equal(output.findings.length, 0, `unexpected findings: ${output.findings.map((f) => f.id).join(', ')}`);
    assert.equal(output.checked.crawlers, 12);
    assert.deepEqual(output.checked.crawlerTokens.slice(0, 3), ['GPTBot', 'OAI-SearchBot', 'ChatGPT-User']);
    const validated = AuditGeoOutputSchema.safeParse(output);
    assert.equal(validated.success, true, validated.error?.message);
});

test('offline audit of a broken page: wildcard robots block, missing llms.txt, no structured data → F with prioritised findings and fix snippets', async () => {
    const output = await auditGeoAiReadiness({ baseUrl: BASE_URL, html: PAGE_BROKEN, robotsTxt: ROBOTS_WILDCARD_BLOCK });
    assert.equal(output.grade, 'F');
    assert.ok(output.geoScore < 40, `score ${output.geoScore}`);
    assert.equal(output.scoreBreakdown.coverageMax, 75, 'llms.txt was not supplied offline, so its 25 points are excluded');
    assert.equal(output.scoreBreakdown.crawlers, 0);
    assert.equal(output.llmsTxt.present, false);
    assert.equal(output.llmsTxt.status, 'not-provided');
    assert.equal(output.crawlerSummary.accidentalSearchBlocks, 2);
    const ids = output.findings.map((f) => f.id);
    for (const expected of ['ROBOTS-SEARCH-BLOCK-OAI-SEARCHBOT', 'ROBOTS-SEARCH-BLOCK-CLAUDE-SEARCHBOT', 'ROBOTS-WILDCARD-DISALLOW-ROOT', 'ROBOTS-BLOCK-CHATGPT-USER', 'ROBOTS-BLOCK-CLAUDEBOT', 'LLMS-TXT-NOT-PROVIDED', 'SD-NO-TITLE', 'SD-NO-DESCRIPTION', 'SD-NO-CANONICAL', 'SD-OG-INCOMPLETE', 'SD-JSONLD-MISSING', 'SEM-NO-MAIN', 'SEM-NO-LANG', 'SEM-NO-H1', 'SEM-IMG-NO-ALT']) {
        assert.ok(ids.includes(expected), `missing finding ${expected}`);
    }
    assert.ok(!ids.includes('ROBOTS-BLOCK-GPTBOT'), 'GPTBot has its own group so it is not blocked');
    assert.ok(!ids.includes('ROBOTS-BLOCK-PERPLEXITYBOT'));
    const priorities = output.findings.map((f) => f.priority);
    assert.equal(priorities[0], 'P0', 'findings sorted by priority');
    const p0 = output.findings.filter((f) => f.priority === 'P0').map((f) => f.id);
    assert.deepEqual(p0, ['ROBOTS-SEARCH-BLOCK-CLAUDE-SEARCHBOT', 'ROBOTS-SEARCH-BLOCK-OAI-SEARCHBOT', 'ROBOTS-WILDCARD-DISALLOW-ROOT', 'SD-NO-TITLE']);
    const search = output.findings.find((f) => f.id === 'ROBOTS-SEARCH-BLOCK-OAI-SEARCHBOT');
    assert.match(search?.fix ?? '', /User-agent: OAI-SearchBot\nAllow: \//);
    assert.match(search?.evidence ?? '', /wildcard-disallow — Disallow: \/ \(line 3\)/);
    const wc = output.findings.find((f) => f.id === 'ROBOTS-WILDCARD-DISALLOW-ROOT');
    assert.match(wc?.detail ?? '', /ChatGPT-User, ClaudeBot/);
    assert.match(output.findings.find((f) => f.id === 'SD-JSONLD-MISSING')?.fix ?? '', /"@type":"Organization"/);
    assert.equal(output.structuredData.title, null);
    assert.equal(output.structuredData.og.count, 0);
    assert.equal(output.structuredData.semantic.h1Count, 0);
    assert.ok(output.structuredData.images.missingAlt >= 1);
    const validated = AuditGeoOutputSchema.safeParse(output);
    assert.equal(validated.success, true, validated.error?.message);
});

test('non-compliant llms.txt and noindex pages produce P1 / P0 findings', async () => {
    const output = await auditGeoAiReadiness({ baseUrl: BASE_URL, html: PAGE_CLEAN.replace('<meta name="robots" content="index">', ''), robotsTxt: ROBOTS_AI_ALLOW, llmsTxt: LLMS_MALFORMED });
    assert.ok(output.findings.some((f) => f.id === 'LLMS-TXT-NON-COMPLIANT' && f.priority === 'P1'));
    assert.equal(output.llmsTxt.present, true);
    assert.equal(output.llmsTxt.compliant, false);
    const noindex = await auditGeoAiReadiness({ baseUrl: BASE_URL, html: PAGE_CLEAN.replace('</head>', '<meta name="robots" content="noindex, nofollow"></head>'), robotsTxt: ROBOTS_AI_ALLOW, llmsTxt: LLMS_VALID });
    assert.ok(noindex.findings.some((f) => f.id === 'SD-NOINDEX' && f.priority === 'P0'));
    const invalidLd = await auditGeoAiReadiness({ baseUrl: BASE_URL, html: PAGE_CLEAN.replace('"@type":"Organization"', '"@type":'), robotsTxt: ROBOTS_AI_ALLOW, llmsTxt: LLMS_VALID });
    assert.ok(invalidLd.findings.some((f) => f.id === 'SD-JSONLD-INVALID'));
    const multiH1 = await auditGeoAiReadiness({ baseUrl: BASE_URL, html: PAGE_CLEAN.replace('<h2>Why teams switch to Northwind</h2>', '<h1>Second</h1>'), robotsTxt: ROBOTS_AI_ALLOW, llmsTxt: LLMS_VALID });
    assert.ok(multiH1.findings.some((f) => f.id === 'SEM-MULTI-H1' && f.priority === 'P2'));
    const minor = await auditGeoAiReadiness({ baseUrl: BASE_URL, html: PAGE_CLEAN, robotsTxt: 'User-agent: *\nAllow: /', llmsTxt: LLMS_VALID.replace(/\): [^\n]+/g, ')') });
    assert.equal(minor.llmsTxt.compliant, true);
    assert.equal(minor.llmsTxt.grade, 'B');
    assert.ok(minor.findings.some((f) => f.id === 'LLMS-TXT-MINOR' && f.priority === 'P2'), 'compliant but under grade A is reported as a minor finding');
});

function liveFetcher(responses: Record<string, { status: number; body: string; headers?: Record<string, string> }>): SafeFetcherDeps {
    return {
        fetchImpl: async (url) => {
            const hit = responses[String(url)];
            if (!hit) return new Response('not found', { status: 404 });
            return new Response(hit.body, { status: hit.status, headers: { 'content-type': 'text/html; charset=utf-8', ...hit.headers } });
        },
        lookup: async () => [{ address: '203.0.113.10', family: 4 }],
    };
}

test('live mode fetches page, robots.txt and llms.txt from the same origin through the injected SSRF-guarded fetcher', async () => {
    const fetcher = createSafeFetcher({}, liveFetcher({ [BASE_URL]: { status: 200, body: PAGE_CLEAN }, 'https://northwind.example/robots.txt': { status: 200, body: ROBOTS_AI_ALLOW }, 'https://northwind.example/llms.txt': { status: 200, body: LLMS_VALID } }));
    const output = await auditGeoAiReadiness({ url: BASE_URL }, { fetcher });
    assert.equal(output.target.mode, 'live');
    assert.equal(output.target.pageStatus, 200);
    assert.equal(output.target.fetchedAt !== null, true);
    assert.equal(output.robots.status, 'ok');
    assert.equal(output.robots.httpStatus, 200);
    assert.equal(output.llmsTxt.status, 'present');
    assert.equal(output.llmsTxt.httpStatus, 200);
    assert.equal(output.llmsFullTxt.present, false, 'llms-full.txt returned 404');
    assert.ok(output.findings.some((f) => f.id === 'LLMS-FULL-MISSING' && f.priority === 'P2'));
    assert.equal(output.grade, 'A');
});

test('live mode reports 404s as missing, server errors as fetch errors and blocked URLs as page fetch failures', async () => {
    const missing = createSafeFetcher({}, liveFetcher({ [BASE_URL]: { status: 200, body: PAGE_CLEAN } }));
    const noFiles = await auditGeoAiReadiness({ url: BASE_URL }, { fetcher: missing });
    assert.equal(noFiles.robots.status, 'missing');
    assert.equal(noFiles.llmsTxt.status, 'missing');
    assert.ok(noFiles.findings.some((f) => f.id === 'ROBOTS-MISSING' && f.priority === 'P2'));
    assert.ok(noFiles.findings.some((f) => f.id === 'LLMS-TXT-MISSING' && f.priority === 'P0'));

    const errored = createSafeFetcher({}, liveFetcher({ [BASE_URL]: { status: 200, body: PAGE_CLEAN }, 'https://northwind.example/robots.txt': { status: 503, body: 'unavailable' }, 'https://northwind.example/llms.txt': { status: 500, body: 'boom' } }));
    const errors = await auditGeoAiReadiness({ url: BASE_URL }, { fetcher: errored });
    assert.equal(errors.robots.status, 'error');
    assert.equal(errors.robots.httpStatus, 503);
    assert.equal(errors.llmsTxt.status, 'error');
    assert.ok(errors.findings.some((f) => f.id === 'ROBOTS-FETCH-ERROR' && f.priority === 'P1'));
    assert.ok(errors.findings.some((f) => f.id === 'LLMS-TXT-FETCH-ERROR'));

    const blocked = await auditGeoAiReadiness({ url: 'http://127.0.0.1:3000/' });
    assert.equal(blocked.target.mode, 'live');
    assert.equal(blocked.robots.status, 'error');
    assert.ok(blocked.findings.some((f) => f.id === 'PAGE-FETCH-FAILED' && f.priority === 'P0'), 'SSRF-blocked page is reported, never fetched');
    assert.equal(blocked.grade, 'F');
});

test('structured data extraction: JSON-LD @graph, OpenGraph, canonical, landmarks, links and text ratio', () => {
    const $ = load(PAGE_CLEAN);
    const report = analyzeStructuredData($, PAGE_CLEAN, BASE_URL);
    assert.equal(report.titleLength, report.title?.length);
    assert.ok(report.descriptionLength >= 50 && report.descriptionLength <= 170);
    assert.deepEqual(report.og.title ? ['og:title'] : [], ['og:title']);
    assert.equal(report.og.siteName, 'Northwind Analytics');
    assert.equal(report.og.type, 'website');
    assert.deepEqual(report.jsonLd.types, ['FAQPage', 'Organization']);
    assert.equal(report.jsonLd.blocks, 1);
    assert.equal(report.jsonLd.parseErrors, 0);
    assert.deepEqual(report.jsonLd.contexts, ['https://schema.org']);
    assert.equal(report.semantic.hasNav, true);
    assert.equal(report.semantic.hasArticle, false);
    assert.equal(report.semantic.headingOutline[0], 'H1: Real-time product analytics without third-party tracking');
    assert.equal(report.links.total, 11);
    assert.equal(report.links.external, 0);
    assert.equal(report.links.withoutText, 0);
    assert.equal(report.images.total, 1);
    assert.equal(report.images.missingAlt, 0);
    assert.equal(report.canonicalIsSelf, true);
    assert.deepEqual(gradeFromScore(95), 'A');
    assert.deepEqual(gradeFromScore(85), 'B');
    assert.deepEqual(gradeFromScore(75), 'C');
    assert.deepEqual(gradeFromScore(65), 'D');
    assert.deepEqual(gradeFromScore(10), 'F');
});
