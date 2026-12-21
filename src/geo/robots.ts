/**
 * robots.txt parser (RFC 9309 subset) and the AI-crawler matrix for 12 major crawlers.
 *
 * Group selection follows RFC 9309 §2.2.1: the crawler token matches a group when the group's user-agent
 * value is a case-insensitive prefix of the token; specific groups win over `*`; matching rules are
 * combined, the longest path wins and `Allow` breaks ties. Comments (`#`) are stripped before parsing.
 */

import { truncate } from '../util/text.js';

export type CrawlerRole = 'search' | 'training' | 'user-fetch' | 'browse' | 'opt-out-control';

export interface AiCrawler {
    token: string;
    vendor: string;
    role: CrawlerRole;
    purpose: string;
    /** Search / answer crawlers: blocking them removes the site from ChatGPT search, Perplexity and Claude answers. */
    isSearchCrawler: boolean;
}

export const AI_CRAWLERS: readonly AiCrawler[] = [
    { token: 'GPTBot', vendor: 'OpenAI', role: 'training', purpose: 'Training ChatGPT / OpenAI models', isSearchCrawler: false },
    { token: 'OAI-SearchBot', vendor: 'OpenAI', role: 'search', purpose: 'ChatGPT search results and citations', isSearchCrawler: true },
    { token: 'ChatGPT-User', vendor: 'OpenAI', role: 'user-fetch', purpose: 'User-triggered link previews inside ChatGPT', isSearchCrawler: false },
    { token: 'ClaudeBot', vendor: 'Anthropic', role: 'browse', purpose: 'Claude model training and user-triggered fetches', isSearchCrawler: false },
    { token: 'Claude-SearchBot', vendor: 'Anthropic', role: 'search', purpose: 'Claude web search results and citations', isSearchCrawler: true },
    { token: 'anthropic-ai', vendor: 'Anthropic', role: 'training', purpose: 'Model training and safety classifiers', isSearchCrawler: false },
    { token: 'PerplexityBot', vendor: 'Perplexity', role: 'search', purpose: 'Perplexity answer indexing and citations', isSearchCrawler: true },
    { token: 'Google-Extended', vendor: 'Google', role: 'opt-out-control', purpose: 'Gemini training / grounding opt-in control (not a crawler)', isSearchCrawler: false },
    { token: 'Applebot-Extended', vendor: 'Apple', role: 'opt-out-control', purpose: 'Apple Intelligence training opt-in control (not a crawler)', isSearchCrawler: false },
    { token: 'CCBot', vendor: 'Common Crawl', role: 'training', purpose: 'Common Crawl corpus used by many LLM providers', isSearchCrawler: false },
    { token: 'Bytespider', vendor: 'ByteDance', role: 'training', purpose: 'Doubao / ByteDance model training', isSearchCrawler: false },
    { token: 'Meta-ExternalAgent', vendor: 'Meta', role: 'training', purpose: 'Meta AI training and ranking', isSearchCrawler: false },
];

export const AI_CRAWLER_TOKENS: readonly string[] = AI_CRAWLERS.map((c) => c.token);

export interface RobotsRule {
    type: 'allow' | 'disallow';
    /** Raw path pattern; empty string for `Disallow:` with no value (= allow all). */
    path: string;
    line: number;
}

export interface RobotsGroup {
    userAgents: string[];
    rules: RobotsRule[];
    crawlDelay?: number;
    line: number;
}

export interface ParsedRobots {
    groups: RobotsGroup[];
    sitemaps: string[];
    lineCount: number;
    warnings: string[];
    /** True when a `*` group disallows `/` (every crawler without an explicit group is blocked). */
    wildcardDisallowRoot: boolean;
}

export type VerdictBasis = 'explicit-allow' | 'explicit-disallow' | 'wildcard-allow' | 'wildcard-disallow' | 'no-rule' | 'empty-group';

export interface CrawlerVerdict {
    crawler: string;
    vendor: string;
    role: CrawlerRole;
    allowed: boolean;
    basis: VerdictBasis;
    /** Which group kind produced the verdict. */
    group: 'explicit' | 'wildcard' | 'none';
    matchedRule: string | null;
    isSearchCrawler: boolean;
    /** Search crawler that is blocked: removes the site from ChatGPT search / Perplexity / Claude answers. */
    accidentalSearchBlock: boolean;
}

/** Remove `# comments` (robots.txt has no escaping, a `#` always starts a comment). */
export function stripRobotsComment(line: string): string {
    const hash = line.indexOf('#');
    return hash >= 0 ? line.slice(0, hash) : line;
}

export function parseRobots(text: string): ParsedRobots {
    const lines = (text ?? '').replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
    const groups: RobotsGroup[] = [];
    const sitemaps: string[] = [];
    const warnings: string[] = [];
    let current: RobotsGroup | null = null;
    let blankSinceLastLine = false;

    lines.forEach((rawLine, index) => {
        const line = stripRobotsComment(rawLine).trim();
        if (!line) {
            blankSinceLastLine = true;
            return;
        }
        const colon = line.indexOf(':');
        if (colon <= 0) {
            warnings.push(`line ${index + 1}: ignored malformed line "${truncate(line, 40)}"`);
            blankSinceLastLine = false;
            return;
        }
        const field = line.slice(0, colon).trim().toLowerCase();
        const value = line.slice(colon + 1).trim();
        const precededByBlank = blankSinceLastLine;
        blankSinceLastLine = false;

        if (field === 'user-agent') {
            if (!value) {
                warnings.push(`line ${index + 1}: empty User-agent ignored`);
                return;
            }
            if (current && (current.rules.length > 0 || precededByBlank)) current = null;
            if (!current) {
                current = { userAgents: [], rules: [], line: index + 1 };
                groups.push(current);
            }
            current.userAgents.push(value);
            return;
        }
        if (field === 'allow' || field === 'disallow') {
            if (!current) {
                warnings.push(`line ${index + 1}: ${field} before any User-agent ignored`);
                return;
            }
            if (field === 'allow') {
                current.rules.push({ type: 'allow', path: value, line: index + 1 });
            } else if (value === '') {
                current.rules.push({ type: 'allow', path: '', line: index + 1 });
            } else {
                current.rules.push({ type: 'disallow', path: value, line: index + 1 });
            }
            return;
        }
        if (field === 'crawl-delay') {
            if (current) {
                const delay = Number.parseFloat(value);
                if (Number.isFinite(delay)) current.crawlDelay = delay;
            }
            return;
        }
        if (field === 'sitemap') {
            if (value) sitemaps.push(value);
            return;
        }
        warnings.push(`line ${index + 1}: unknown field "${field}" ignored`);
    });

    const wildcardDisallowRoot = groups.some((g) => g.userAgents.includes('*') && g.rules.some((r) => r.type === 'disallow' && r.path === '/'));
    return { groups, sitemaps, lineCount: lines.length, warnings, wildcardDisallowRoot };
}

/** RFC 9309 §2.2.2 path matching with `*` wildcard and `$` end anchor. */
export function robotsPatternMatches(pattern: string, path: string): boolean {
    let body = pattern;
    let anchored = false;
    if (body.endsWith('$')) {
        body = body.slice(0, -1);
        anchored = true;
    }
    const source = body
        .split('*')
        .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*');
    const re = new RegExp(`^${source}${anchored ? '$' : ''}`);
    return re.test(path);
}

function specificity(pattern: string): number {
    return pattern.replace(/\*/g, '').replace(/\$$/, '').length;
}

function groupMatches(group: RobotsGroup, token: string): 'explicit' | 'wildcard' | null {
    const lower = token.toLowerCase();
    if (group.userAgents.some((ua) => ua === '*')) return 'wildcard';
    if (group.userAgents.some((ua) => lower.startsWith(ua.toLowerCase()))) return 'explicit';
    return null;
}

export function evaluateCrawler(parsed: ParsedRobots, token: string, path = '/'): Omit<CrawlerVerdict, 'crawler' | 'vendor' | 'role' | 'isSearchCrawler' | 'accidentalSearchBlock'> {
    const explicit = parsed.groups.filter((g) => groupMatches(g, token) === 'explicit');
    const wildcard = parsed.groups.filter((g) => groupMatches(g, token) === 'wildcard');
    const chosen = explicit.length ? explicit : wildcard;
    const kind: 'explicit' | 'wildcard' | 'none' = explicit.length ? 'explicit' : wildcard.length ? 'wildcard' : 'none';
    if (!chosen.length) return { allowed: true, basis: 'no-rule', group: 'none', matchedRule: null };
    const rules = chosen.flatMap((g) => g.rules);
    if (rules.length === 0) return { allowed: true, basis: 'empty-group', group: kind, matchedRule: '(empty group = allow all)' };

    let best: RobotsRule | null = null;
    for (const rule of rules) {
        if (rule.path === '' || robotsPatternMatches(rule.path, path)) {
            const score = rule.path === '' ? 0 : specificity(rule.path);
            const bestScore = best ? (best.path === '' ? 0 : specificity(best.path)) : -1;
            if (!best || score > bestScore || (score === bestScore && rule.type === 'allow')) best = rule;
        }
    }
    if (!best) return { allowed: true, basis: 'no-rule', group: kind, matchedRule: null };
    const prefix = kind === 'explicit' ? 'explicit' : 'wildcard';
    const allowed = best.type === 'allow';
    return {
        allowed,
        basis: `${prefix}-${allowed ? 'allow' : 'disallow'}` as VerdictBasis,
        group: kind,
        matchedRule: `${best.type === 'allow' ? 'Allow' : 'Disallow'}: ${best.path || '(empty)'} (line ${best.line})`,
    };
}

export function evaluateCrawlers(parsed: ParsedRobots, path = '/'): CrawlerVerdict[] {
    return AI_CRAWLERS.map((crawler) => {
        const verdict = evaluateCrawler(parsed, crawler.token, path);
        return {
            crawler: crawler.token,
            vendor: crawler.vendor,
            role: crawler.role,
            ...verdict,
            isSearchCrawler: crawler.isSearchCrawler,
            accidentalSearchBlock: crawler.isSearchCrawler && !verdict.allowed,
        };
    });
}

/** 汇总 robots 评估结果；正常评估时 unknown 恒为 0（未知状态由 audit 层单独填写）。 */
export function summarizeCrawlers(verdicts: CrawlerVerdict[]): { allowed: number; blocked: number; accidentalSearchBlocks: number; blockedTokens: string[]; unknown: number } {
    const blocked = verdicts.filter((v) => !v.allowed);
    return {
        allowed: verdicts.length - blocked.length,
        blocked: blocked.length,
        accidentalSearchBlocks: blocked.filter((v) => v.accidentalSearchBlock).length,
        blockedTokens: blocked.map((v) => v.crawler),
        unknown: 0,
    };
}
