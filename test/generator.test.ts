import { test } from 'node:test';
import assert from 'node:assert/strict';
import { categorizeLinks, collectRedFlags, extractLinks, extractTitle, generateLlmsTxtAndTeaser, renderLlmsTxt } from '../dist/generator/index.js';
import { parseLlmsTxt } from '../dist/geo/llmstxt.js';
import { runWcagQuickcheck } from '../dist/wcag/quickcheck.js';
import { auditGeoAiReadiness } from '../dist/geo/audit.js';
import { GenerateOutputSchema } from '../dist/schemas.js';
import { createSafeFetcher } from '../dist/net/safe-fetch.js';
import { BASE_URL, LLMS_VALID, PAGE_BROKEN, PAGE_CLEAN, ROBOTS_AI_ALLOW, ROBOTS_WILDCARD_BLOCK } from './helpers.js';

test('link extraction resolves relative hrefs, drops external/anchor/mailto/file links, keeps first label per URL and prefers navigation order', () => {
    const html = `<html><body><header><nav><a href="/docs/start?x=1#top">Getting started</a><a href="https://other.example/x">Other site</a><a href="mailto:hi@example.com">Mail</a><a href="#top">Top</a><a href="/file.pdf">PDF</a><a href="/pricing">Plans</a><a href="/docs/start?x=1">Docs again</a></nav></header><main><a href="/blog/1">Post</a><a href="/pricing">Pricing again</a><a href="/no-text" aria-label="Labelled link"></a></main></body></html>`;
    const { links } = extractLinks(html, BASE_URL);
    assert.deepEqual(
        links.map((l) => [l.label, l.href, l.priority]),
        [
            ['Getting started', 'https://northwind.example/docs/start?x=1', 0],
            ['Plans', 'https://northwind.example/pricing', 0],
            ['Post', 'https://northwind.example/blog/1', 1],
            ['Labelled link', 'https://northwind.example/no-text', 1],
        ],
    );
    const categories = categorizeLinks(links, 8);
    assert.deepEqual(categories.map((c) => [c.name, c.links.map((l) => l.label)]), [
        ['Docs', ['Getting started']],
        ['Pricing', ['Plans']],
        ['Blog', ['Post']],
    ]);
    assert.ok(categories.every((c) => c.links.every((l) => l.description && l.description.length > 0)), 'every generated link has a description');
});

test('title, summary and brand extraction honours overrides and falls back through meta / og / first paragraph', () => {
    const html = `<html><head><title>Northwind Analytics — Product analytics</title><meta name="description" content="Funnels for product teams."><meta property="og:site_name" content="Northwind"></head><body><main><p>This paragraph is long enough to be used as a fallback summary for the generated llms.txt file.</p></main></body></html>`;
    assert.deepEqual(extractTitle(html, 'northwind.example'), { title: 'Northwind Analytics — Product analytics', summary: 'Funnels for product teams.', brand: 'Northwind' });
    assert.deepEqual(extractTitle(html, 'northwind.example', 'Acme', 'Tagline here'), { title: 'Acme', summary: 'Tagline here', brand: 'Acme' });
    const bare = extractTitle('<html><body><main><p></p></main></body></html>', 'bare.example');
    assert.equal(bare.title, 'bare.example — bare.example');
    assert.equal(bare.brand, 'bare.example');
    assert.match(bare.summary, /^bare\.example — bare\.example/);
});

test('rendered llms.txt is deterministic and itself passes the llmstxt.org grader with grade A', () => {
    const categories = categorizeLinks(extractLinks(PAGE_CLEAN, BASE_URL).links, 8);
    const draft = renderLlmsTxt('Northwind Analytics', 'Funnels, retention and session replay for product teams.', categories);
    assert.equal(draft, renderLlmsTxt('Northwind Analytics', 'Funnels, retention and session replay for product teams.', categories));
    assert.match(draft, /^# Northwind Analytics\n\n> Funnels, retention and session replay for product teams\.\n\n## Docs\n\n- \[Getting started\]\(https:\/\/northwind\.example\/docs\/getting-started\): /);
    assert.match(draft, /## Legal \(optional\)\n\n- \[Privacy policy\]\(https:\/\/northwind\.example\/privacy\): /);
    assert.ok(draft.endsWith('\n'));
    const parsed = parseLlmsTxt(draft);
    assert.equal(parsed.compliant, true, parsed.specIssues.join('; '));
    assert.equal(parsed.grade, 'A', parsed.specIssues.join('; '));
    assert.equal(parsed.h1Count, 1);
    assert.deepEqual(parsed.sections.map((s) => s.heading), ['Docs', 'Pricing', 'Product', 'Blog', 'About', 'Legal']);
    assert.ok(parsed.totalLinks >= 7);
});

test('generate_llms_txt_and_teaser is deterministic, produces the two deliverables and validates against the output schema', async () => {
    const input = { baseUrl: BASE_URL, html: PAGE_CLEAN, robotsTxt: ROBOTS_AI_ALLOW, llmsTxt: LLMS_VALID };
    const first = await generateLlmsTxtAndTeaser(input);
    const second = await generateLlmsTxtAndTeaser(input);
    assert.equal(first.llmsTxt, second.llmsTxt);
    assert.equal(first.teaser, second.teaser);
    assert.deepEqual(first.topRedFlags, second.topRedFlags);
    assert.equal(first.target.mode, 'offline');
    assert.equal(first.target.host, 'northwind.example');
    assert.equal(first.llmsTxtFileName, '/llms.txt');
    assert.match(first.llmsTxt, /^# Northwind Analytics — Real-time product analytics for SaaS teams\n\n> /);
    assert.equal(first.extracted.brandName, 'Northwind Analytics');
    assert.deepEqual(first.existingLlmsTxt, { present: true, compliant: true, grade: 'A' });
    assert.equal(first.scores.geoScore, 100);
    assert.equal(first.scores.geoGrade, 'A');
    assert.equal(first.scores.wcagScore, 100);
    assert.equal(first.scores.crawlersAllowed, 12);
    assert.equal(first.topRedFlags.length, 3);
    assert.ok(first.topRedFlags.every((f) => f.priority === 'none'), 'a clean page yields no red flags, only confirmations');
    assert.match(first.teaser, /^# AI Search Readiness & Accessibility — Teaser Audit Card\n/);
    assert.match(first.teaser, /\*\*Site:\*\* northwind\.example/);
    assert.match(first.teaser, /\| \*\*100\/100\*\* \(grade A\) \| \*\*100\/100\*\* \| 12\/12 \| /);
    assert.match(first.teaser, /## Draft `\/llms\.txt`\n\n```markdown\n# Northwind Analytics/);
    assert.match(first.teaser, /not legal advice/);
    const validated = GenerateOutputSchema.safeParse({ ...first, billing: { mode: 'dry-run', chargedUsd: null, events: [] } });
    assert.equal(validated.success, true, validated.error?.message);

    const overridden = await generateLlmsTxtAndTeaser({ ...input, brandName: 'Northwind', tagline: 'Analytics for product teams.' });
    assert.match(overridden.llmsTxt, /^# Northwind\n\n> Analytics for product teams\.\n/);
});

test('broken page: the teaser highlights the top 3 evidence-backed GEO + WCAG red flags with fixes', async () => {
    const output = await generateLlmsTxtAndTeaser({ baseUrl: BASE_URL, html: PAGE_BROKEN, robotsTxt: ROBOTS_WILDCARD_BLOCK });
    assert.equal(output.scores.geoGrade, 'F');
    assert.ok(output.scores.wcagScore < 10);
    assert.equal(output.topRedFlags.length, 3);
    assert.deepEqual(
        output.topRedFlags.map((f) => [f.rank, f.source, f.priority]),
        [
            [1, 'GEO', 'P0'],
            [2, 'GEO', 'P0'],
            [3, 'GEO', 'P0'],
        ],
    );
    assert.match(output.topRedFlags[0].title, /Claude-SearchBot/);
    assert.match(output.topRedFlags[1].title, /OAI-SearchBot/);
    assert.match(output.topRedFlags[2].title, /disallows "\/" for every crawler/);
    for (const flag of output.topRedFlags) {
        assert.ok(flag.evidence && flag.fix, `${flag.title} carries evidence and a fix`);
        assert.match(output.teaser, new RegExp(`### ${flag.rank}\\. ${flag.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    }
    assert.match(output.teaser, /2 AI search crawlers are blocked by robots.txt \(OAI-SearchBot, Claude-SearchBot\)/);
    assert.match(output.teaser, /23 static violations across 15 of 15 rules/);
    assert.deepEqual(output.existingLlmsTxt, { present: false, compliant: false, grade: null });
    assert.match(output.llmsTxt, /^# Northwind Analytics — Real-time product analytics for SaaS teams|^# northwind\.example/);
    assert.ok(parseLlmsTxt(output.llmsTxt).compliant, 'the draft is spec-compliant even for a broken page');
});

test('red-flag ranking mixes GEO and WCAG by severity with a stable order', async () => {
    const geo = await auditGeoAiReadiness({ baseUrl: BASE_URL, html: PAGE_CLEAN, robotsTxt: 'User-agent: *\nAllow: /\n\nUser-agent: Claude-SearchBot\nDisallow: /', llmsTxt: LLMS_VALID });
    assert.deepEqual(geo.findings.filter((f) => f.priority === 'P0').map((f) => f.id), ['ROBOTS-SEARCH-BLOCK-CLAUDE-SEARCHBOT']);
    const wcag = runWcagQuickcheck(PAGE_CLEAN.replace('<img src="/img/dashboard.png" alt="Dashboard', '<img data-x="Dashboard').replace('alt="">', 'title="">'), { mode: 'html' });
    assert.ok(wcag.violations.some((v) => v.ruleId === 'img-alt'));
    const flags = collectRedFlags(geo, wcag);
    assert.equal(flags.length, 3);
    assert.deepEqual(flags.map((f) => f.source), ['GEO', 'WCAG', 'GEO'], 'P0 GEO finding, then the critical WCAG rule, then the P1 GEO findings');
    assert.equal(flags[1].priority, 'critical');
    assert.match(flags[1].title, /WCAG 1\.1\.1 Non-text Content: Image alternative text/);
    assert.match(flags[1].fix, /→/);
    assert.equal(flags[2].priority, 'none', 'with only two real red flags the third slot carries a confirmation');
    assert.equal(flags[2].source, 'GEO');
});

test('live mode uses the injected SSRF-guarded fetcher for the page, robots.txt and llms.txt', async () => {
    const calls: string[] = [];
    const fetcher = createSafeFetcher({}, {
        fetchImpl: async (url) => {
            calls.push(String(url));
            if (String(url) === BASE_URL) return new Response(PAGE_CLEAN, { status: 200 });
            if (String(url).endsWith('/robots.txt')) return new Response(ROBOTS_AI_ALLOW, { status: 200 });
            if (String(url).endsWith('/llms.txt')) return new Response(LLMS_VALID, { status: 200 });
            return new Response('nf', { status: 404 });
        },
        lookup: async () => [{ address: '203.0.113.10', family: 4 }],
    });
    const output = await generateLlmsTxtAndTeaser({ url: BASE_URL }, { fetcher });
    assert.equal(output.target.mode, 'live');
    assert.equal(output.target.url, BASE_URL);
    assert.deepEqual(calls, [BASE_URL, 'https://northwind.example/robots.txt', 'https://northwind.example/llms.txt']);
    assert.equal(output.scores.geoScore, 100);
    assert.equal(output.existingLlmsTxt.grade, 'A');
});
