/**
 * WCAG 2.2 AA quick-check runner: executes the 15 static rules, attaches selector / line / snippet and a
 * copy-paste patch to every violation, and derives the 0–100 quick score.
 */

import { load } from 'cheerio';
import { buildOpenTag, cssSelector, nthOfTag, outerSnippet, rawOpenTag } from '../util/html.js';
import { roundTo } from '../util/text.js';
import { IMPACT_ORDER, IMPACT_WEIGHT, RULE_COUNT, WCAG_RULES, type RawViolation, type WcagRule } from './rules.js';
import type { WcagQuickcheckOutput, WcagViolationDto } from '../schemas.js';

export const WCAG_DISCLAIMER =
    'Static HTML quick-check only: it complements — does not replace — manual keyboard navigation (Tab / Enter / Escape), screen-reader testing (VoiceOver, NVDA), contrast measurement, focus visibility and user testing required for a full WCAG 2.2 AA / EN 301 549 conformance assessment. Not legal advice.';

export interface QuickcheckOptions {
    url?: string | null;
    mode: 'html' | 'live';
    includePassed?: boolean;
}

export function describeViolation($: ReturnType<typeof load>, html: string, rule: WcagRule, raw: RawViolation): WcagViolationDto {
    const nth = nthOfTag($, raw.element);
    const located = rawOpenTag(html, raw.element.tagName, nth);
    const before = located?.tag ?? buildOpenTag(raw.element);
    return {
        ruleId: rule.id,
        ruleName: rule.name,
        criterion: rule.criterion,
        criterionTitle: rule.criterionTitle,
        level: rule.level,
        impact: rule.impact,
        message: raw.message,
        selector: cssSelector(raw.element),
        line: located?.line ?? null,
        snippet: outerSnippet($, raw.element, 140),
        patch: { before, after: raw.patch.after, note: raw.patch.note },
    };
}

export function runWcagRules(html: string): { violations: WcagViolationDto[]; perRule: Array<{ rule: WcagRule; count: number }> } {
    const $ = load(html);
    const violations: WcagViolationDto[] = [];
    const perRule: Array<{ rule: WcagRule; count: number }> = [];
    for (const rule of WCAG_RULES) {
        const raw = rule.run({ $, html });
        perRule.push({ rule, count: raw.length });
        raw.forEach((item) => violations.push(describeViolation($, html, rule, item)));
    }
    violations.sort((a, b) => IMPACT_ORDER[a.impact] - IMPACT_ORDER[b.impact] || WCAG_RULES.findIndex((r) => r.id === a.ruleId) - WCAG_RULES.findIndex((r) => r.id === b.ruleId) || (a.line ?? Number.MAX_SAFE_INTEGER) - (b.line ?? Number.MAX_SAFE_INTEGER));
    return { violations, perRule };
}

export function scoreFromPerRule(perRule: Array<{ rule: WcagRule; count: number }>): number {
    let penalty = 0;
    for (const { rule, count } of perRule) {
        if (!count) continue;
        penalty += IMPACT_WEIGHT[rule.impact] * Math.min(1 + 0.5 * (count - 1), 3);
    }
    return Math.max(0, Math.round(100 - roundTo(penalty, 2)));
}

export function runWcagQuickcheck(html: string, options: QuickcheckOptions): Omit<WcagQuickcheckOutput, 'billing'> {
    const { violations, perRule } = runWcagRules(html);
    const $ = load(html);
    const pageTitle = $('title').first().text().replace(/\s+/g, ' ').trim() || null;
    const summary = {
        critical: violations.filter((v) => v.impact === 'critical').length,
        serious: violations.filter((v) => v.impact === 'serious').length,
        moderate: violations.filter((v) => v.impact === 'moderate').length,
        violations: violations.length,
        rulesTriggered: perRule.filter((r) => r.count > 0).length,
        rulesChecked: RULE_COUNT,
    };
    const passedRules = perRule.filter((r) => r.count === 0).map((r) => ({ ruleId: r.rule.id, ruleName: r.rule.name, criterion: r.rule.criterion }));
    return {
        target: { url: options.url ?? null, mode: options.mode, pageTitle, bytes: Buffer.byteLength(html, 'utf8') },
        wcagQuickScore: scoreFromPerRule(perRule),
        summary,
        violations,
        passedRules: options.includePassed === false ? [] : passedRules,
        disclaimer: WCAG_DISCLAIMER,
    };
}
