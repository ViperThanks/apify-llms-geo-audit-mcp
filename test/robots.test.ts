import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AI_CRAWLERS, AI_CRAWLER_TOKENS, evaluateCrawler, evaluateCrawlers, parseRobots, robotsPatternMatches, stripRobotsComment, summarizeCrawlers } from '../dist/geo/robots.js';
import { ROBOTS_AI_ALLOW, ROBOTS_WILDCARD_BLOCK } from './helpers.js';

const REQUIRED_TOKENS = ['GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'ClaudeBot', 'Claude-SearchBot', 'anthropic-ai', 'PerplexityBot', 'Google-Extended', 'Applebot-Extended', 'CCBot', 'Bytespider', 'Meta-ExternalAgent'];

test('the matrix covers the 12 major AI crawlers with vendor, role and search-crawler flags', () => {
    assert.equal(AI_CRAWLERS.length, 12);
    for (const token of REQUIRED_TOKENS) assert.ok(AI_CRAWLER_TOKENS.includes(token), token);
    const search = AI_CRAWLERS.filter((c) => c.isSearchCrawler).map((c) => c.token).sort();
    assert.deepEqual(search, ['Claude-SearchBot', 'OAI-SearchBot', 'PerplexityBot']);
    assert.equal(AI_CRAWLERS.find((c) => c.token === 'Google-Extended')?.role, 'opt-out-control');
    assert.equal(AI_CRAWLERS.find((c) => c.token === 'ChatGPT-User')?.role, 'user-fetch');
    assert.ok(AI_CRAWLERS.every((c) => c.vendor && c.purpose));
});

test('parser strips comments, tolerates CRLF, lowercases field names and groups user-agments correctly', () => {
    assert.equal(stripRobotsComment('Disallow: /private    # inline comment'), 'Disallow: /private    ');
    assert.equal(stripRobotsComment('# full line comment'), '');
    const text = 'User-agent: A\r\nUser-agent: B\r\nDisallow: /x\r\n\r\nUser-agent: C\r\nAllow: /\r\nSitemap: https://example.com/sitemap.xml\r\nCrawl-delay: 2.5\r\nGarbage line\r\n';
    const parsed = parseRobots(text);
    assert.equal(parsed.groups.length, 2);
    assert.deepEqual(parsed.groups[0].userAgents, ['A', 'B']);
    assert.deepEqual(parsed.groups[0].rules.map((r) => `${r.type} ${r.path}`), ['disallow /x']);
    assert.deepEqual(parsed.groups[1].userAgents, ['C']);
    assert.equal(parsed.groups[1].rules[0].type, 'allow');
    assert.equal(parsed.groups[1].crawlDelay, 2.5);
    assert.deepEqual(parsed.sitemaps, ['https://example.com/sitemap.xml']);
    assert.equal(parsed.warnings.length, 1);
    assert.equal(parsed.lineCount, 10, 'CRLF text with a trailing newline splits into 10 lines');
    assert.equal(parsed.wildcardDisallowRoot, false);
});

test('empty group (= allow all) idiom is honoured: GPTBot allowed even when * disallows everything', () => {
    const parsed = parseRobots('User-agent: GPTBot\n\nUser-agent: *\nDisallow: /');
    assert.equal(parsed.groups.length, 2);
    const gpt = evaluateCrawler(parsed, 'GPTBot');
    assert.equal(gpt.allowed, true);
    assert.equal(gpt.basis, 'empty-group');
    const claude = evaluateCrawler(parsed, 'ClaudeBot');
    assert.equal(claude.allowed, false);
    assert.equal(claude.basis, 'wildcard-disallow');
});

test('wildcard block with explicit override: PerplexityBot explicitly allowed, search crawlers accidentally blocked', () => {
    const parsed = parseRobots(ROBOTS_WILDCARD_BLOCK);
    assert.equal(parsed.wildcardDisallowRoot, true);
    const matrix = evaluateCrawlers(parsed);
    assert.equal(matrix.length, 12);
    const byToken = Object.fromEntries(matrix.map((v) => [v.crawler, v]));
    assert.equal(byToken['PerplexityBot'].allowed, true);
    assert.equal(byToken['PerplexityBot'].basis, 'explicit-allow');
    assert.equal(byToken['PerplexityBot'].group, 'explicit');
    assert.equal(byToken['OAI-SearchBot'].allowed, false);
    assert.equal(byToken['OAI-SearchBot'].basis, 'wildcard-disallow');
    assert.equal(byToken['OAI-SearchBot'].accidentalSearchBlock, true);
    assert.equal(byToken['Claude-SearchBot'].accidentalSearchBlock, true);
    assert.equal(byToken['Claude-SearchBot'].allowed, false);
    assert.equal(byToken['GPTBot'].allowed, true, 'GPTBot has its own group with a path-scoped disallow, so / stays allowed');
    assert.equal(byToken['GPTBot'].group, 'explicit');
    assert.equal(byToken['GPTBot'].basis, 'no-rule');
    assert.equal(byToken['ChatGPT-User'].allowed, false);
    assert.equal(byToken['ChatGPT-User'].accidentalSearchBlock, false, 'not a search crawler');
    const summary = summarizeCrawlers(matrix);
    assert.equal(summary.blocked, 10);
    assert.equal(summary.allowed, 2);
    assert.equal(summary.accidentalSearchBlocks, 2);
    assert.ok(summary.blockedTokens.includes('Bytespider'));
});

test('user-agent matching is case-insensitive and prefix-based (RFC 9309)', () => {
    const parsed = parseRobots('User-agent: gptbot\nDisallow: /\n\nUser-agent: CLAUDE\nAllow: /\n\nuser-agent: perplexity\nDisallow: /');
    assert.equal(evaluateCrawler(parsed, 'GPTBot').allowed, false);
    assert.equal(evaluateCrawler(parsed, 'GPTBot').basis, 'explicit-disallow');
    assert.equal(evaluateCrawler(parsed, 'ClaudeBot').basis, 'explicit-allow');
    assert.equal(evaluateCrawler(parsed, 'Claude-SearchBot').basis, 'explicit-allow');
    const matrix = evaluateCrawlers(parsed);
    const perplexity = matrix.find((v) => v.crawler === 'PerplexityBot');
    assert.equal(perplexity?.allowed, false);
    assert.equal(perplexity?.accidentalSearchBlock, true);
    assert.equal(evaluateCrawler(parsed, 'CCBot').basis, 'no-rule');
});

test('explicit disallow of a search crawler is flagged as accidental block; missing robots means allowed by default', () => {
    const parsed = parseRobots('User-agent: OAI-SearchBot\nDisallow: /');
    const verdict = evaluateCrawler(parsed, 'OAI-SearchBot');
    assert.equal(verdict.allowed, false);
    assert.equal(verdict.basis, 'explicit-disallow');
    assert.equal(evaluateCrawlers(parsed).find((v) => v.crawler === 'OAI-SearchBot')?.accidentalSearchBlock, true);
    assert.match(verdict.matchedRule ?? '', /Disallow: \/ \(line 2\)/);

    const empty = parseRobots('');
    const all = evaluateCrawlers(empty);
    assert.ok(all.every((v) => v.allowed && v.basis === 'no-rule' && v.group === 'none'));
    const wildcardAllow = parseRobots('User-agent: *\nAllow: /');
    assert.equal(evaluateCrawler(wildcardAllow, 'CCBot').basis, 'wildcard-allow');
    const emptyDisallow = parseRobots('User-agent: *\nDisallow:');
    assert.equal(evaluateCrawler(emptyDisallow, 'CCBot').basis, 'wildcard-allow');
});

test('path matching honours wildcards, end anchors and longest-match with Allow winning ties', () => {
    assert.equal(robotsPatternMatches('/', '/'), true);
    assert.equal(robotsPatternMatches('/admin', '/'), false);
    assert.equal(robotsPatternMatches('/*.php', '/index.php'), true);
    assert.equal(robotsPatternMatches('/*.php', '/index.php?x=1'), true);
    assert.equal(robotsPatternMatches('/*.php$', '/index.php?x=1'), false);
    assert.equal(robotsPatternMatches('/*.php$', '/index.php'), true);
    assert.equal(robotsPatternMatches('/*?', '/search?q=1'), true);
    assert.equal(robotsPatternMatches('/*?/', '/search?/q=1'), true);
    assert.equal(robotsPatternMatches('/*?/', '/search?q=1'), false);
    assert.equal(robotsPatternMatches('/a*/b', '/a1/x/b'), true);

    const parsed = parseRobots('User-agent: *\nDisallow: /\nAllow: /public');
    assert.equal(evaluateCrawler(parsed, 'GPTBot', '/').allowed, false);
    assert.equal(evaluateCrawler(parsed, 'GPTBot', '/public/page').allowed, true);
    assert.equal(evaluateCrawler(parsed, 'GPTBot', '/private').allowed, false);

    const tie = parseRobots('User-agent: *\nDisallow: /docs\nAllow: /docs');
    assert.equal(evaluateCrawler(tie, 'GPTBot', '/docs').allowed, true, 'equal length: Allow wins');
});
