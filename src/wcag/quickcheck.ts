/**
 * WCAG 2.2 AA quick-check runner: executes the 15 static rules, attaches selector / line / snippet and a
 * copy-paste patch to every violation, and derives the 0–100 quick score.
 *
 * 性能与输出上限（2026-12 R1 审计 B2/S6）：
 *   - 源码定位改用 HtmlSourceIndex 单遍索引（注释 / script 等 raw-text 区间不计入），避免每条违规 O(n) 扫描导致 O(n²)；
 *   - 每条规则执行之间让出事件循环（setImmediate），长页面分析期间 /health 等请求仍可响应；
 *   - structuredContent.violations 按「每规则 200 / 总量 500」截断，summary 与评分仍按全量计数，输出 truncated + totalCount。
 */

import { load } from 'cheerio';
import { buildOpenTag, cssSelector, HtmlSourceIndex, isElement, outerSnippet, sourceOpenTagAttributes } from '../util/html.js';
import { roundTo } from '../util/text.js';
import { IMPACT_ORDER, IMPACT_WEIGHT, RULE_COUNT, WCAG_RULES, type RawViolation, type WcagRule } from './rules.js';
import type { WcagQuickcheckOutput, WcagViolationDto } from '../schemas.js';
import type { Element } from 'domhandler';
import { logger } from '../log.js';

export const WCAG_DISCLAIMER =
    'Static HTML quick-check only: it complements — does not replace — manual keyboard navigation (Tab / Enter / Escape), screen-reader testing (VoiceOver, NVDA), contrast measurement, focus visibility and user testing required for a full WCAG 2.2 AA / EN 301 549 conformance assessment. Not legal advice.';

/** structuredContent 中每条规则最多保留的违规明细数（全量计数仍用于评分与 summary）。 */
export const WCAG_MAX_VIOLATIONS_PER_RULE = 200;
/** structuredContent.violations 总量上限，防止 1 MiB 输入放大成数 MB 响应。 */
export const WCAG_MAX_VIOLATIONS = 500;

export interface QuickcheckOptions {
    url?: string | null;
    mode: 'html' | 'live';
    includePassed?: boolean;
}

/** 规则执行结果：violations 明细可能被截断，perRule/totalCount 为全量计数。 */
export interface WcagRuleRunResult {
    violations: WcagViolationDto[];
    perRule: Array<{ rule: WcagRule; count: number }>;
    /** 截断前的违规总数（全量）。 */
    totalCount: number;
    /** 输出是否因上限被截断。 */
    truncated: boolean;
}

/** 让出事件循环，使 HTTP 健康检查与其它会话在长页面分析期间仍能调度。 */
function yieldToEventLoop(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
}

/** 建立 DOM 元素 → 同类标签序号（0 起始）的 WeakMap，供 O(1) 源码定位使用。 */
function indexDocumentElements($: ReturnType<typeof load>): WeakMap<Element, number> {
    const counters = new Map<string, number>();
    const nthByElement = new WeakMap<Element, number>();
    $('*').each((_i, node) => {
        if (!isElement(node)) return;
        const name = node.tagName.toLowerCase();
        const next = counters.get(name) ?? 0;
        nthByElement.set(node, next);
        counters.set(name, next + 1);
    });
    return nthByElement;
}

/** 一致性校验比对的关键属性：源码开标签与 parse5 DOM 元素在这些属性上必须一致，否则视为错位。 */
const SOURCE_MATCH_ATTRS = ['id', 'src', 'href', 'name', 'alt', 'title'] as const;

/**
 * N1：源码索引按「标签名 + 序数」定位，但 parse5 可能丢弃 select 内标签、或在 svg/math 外来内容中
 * 改变解析规则，导致源码第 n 个同名标签与 DOM 第 n 个元素不是同一个。这里解析源码开标签属性并与
 * DOM attribs 比对（双方都检查上述关键属性），不一致即判定无法可靠定位。
 */
export function sourceTagMatchesElement(tag: string, el: Element): boolean {
    const sourceAttrs = sourceOpenTagAttributes(tag);
    if (!sourceAttrs) return false;
    for (const key of SOURCE_MATCH_ATTRS) {
        const fromSource = sourceAttrs[key];
        const fromDom = el.attribs[key];
        if (fromSource === undefined && fromDom === undefined) continue;
        if (fromSource === undefined || fromDom === undefined) return false;
        if (fromSource !== fromDom) return false;
    }
    return true;
}

/**
 * 把单条原始违规描述为 DTO：selector/行号/片段/patch 一次算好，行号来自单遍源码索引。
 * 若源码定位结果与 DOM 属性不一致（N1 残留错位，如 select 丢弃标签 / svg>title 同名元素），
 * 记录告警并降级为未定位描述（line=null，patch.before 用 DOM 重建），绝不输出错位的行号/源码片段。
 */
export function describeViolation(
    $: ReturnType<typeof load>,
    rule: WcagRule,
    raw: RawViolation,
    sourceIndex: HtmlSourceIndex,
    nthByElement: WeakMap<Element, number>,
): WcagViolationDto {
    const nth = nthByElement.get(raw.element) ?? -1;
    let located = nth >= 0 ? sourceIndex.locate(raw.element.tagName, nth) : null;
    if (located && !sourceTagMatchesElement(located.tag, raw.element)) {
        logger.warn('source tag does not match DOM element; downgrading line and patch.before', {
            ruleId: rule.id,
            tag: raw.element.tagName,
            candidateLine: located.line,
            candidateTag: located.tag.slice(0, 120),
            domId: raw.element.attribs['id'] ?? null,
            domSrc: raw.element.attribs['src'] ?? null,
        });
        located = null;
    }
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

/**
 * 异步执行全部 15 条规则。
 * 每条规则之间让出事件循环；perRule.count 保留全量计数，violations 明细按上限截断。
 */
export async function runWcagRules(html: string): Promise<WcagRuleRunResult> {
    const $ = load(html);
    const sourceIndex = new HtmlSourceIndex(html);
    const nthByElement = indexDocumentElements($);
    const violations: WcagViolationDto[] = [];
    const perRule: Array<{ rule: WcagRule; count: number }> = [];
    for (const rule of WCAG_RULES) {
        await yieldToEventLoop();
        const raw = rule.run({ $, html });
        perRule.push({ rule, count: raw.length });
        for (const item of raw.slice(0, WCAG_MAX_VIOLATIONS_PER_RULE)) {
            violations.push(describeViolation($, rule, item, sourceIndex, nthByElement));
        }
    }
    violations.sort((a, b) => IMPACT_ORDER[a.impact] - IMPACT_ORDER[b.impact] || WCAG_RULES.findIndex((r) => r.id === a.ruleId) - WCAG_RULES.findIndex((r) => r.id === b.ruleId) || (a.line ?? Number.MAX_SAFE_INTEGER) - (b.line ?? Number.MAX_SAFE_INTEGER));
    const totalCount = perRule.reduce((sum, entry) => sum + entry.count, 0);
    if (violations.length > WCAG_MAX_VIOLATIONS) violations.length = WCAG_MAX_VIOLATIONS;
    return { violations, perRule, totalCount, truncated: violations.length < totalCount };
}

/** 按规则 impact 权重与实例数计算 0–100 分（单规则最多按 3 倍权重扣分，使用全量 count）。 */
export function scoreFromPerRule(perRule: Array<{ rule: WcagRule; count: number }>): number {
    let penalty = 0;
    for (const { rule, count } of perRule) {
        if (!count) continue;
        penalty += IMPACT_WEIGHT[rule.impact] * Math.min(1 + 0.5 * (count - 1), 3);
    }
    return Math.max(0, Math.round(100 - roundTo(penalty, 2)));
}

/** 汇总各规则的 impact 与全量 count，确保截断不影响 summary 计数与评分。 */
function summarizeByImpact(perRule: Array<{ rule: WcagRule; count: number }>): { critical: number; serious: number; moderate: number } {
    const totals = { critical: 0, serious: 0, moderate: 0 };
    for (const { rule, count } of perRule) totals[rule.impact] += count;
    return totals;
}

/** 异步执行 15 条规则并组装输出：summary/score 用全量计数，violations 明细受上限截断并标记 truncated/totalCount。 */
export async function runWcagQuickcheck(html: string, options: QuickcheckOptions): Promise<Omit<WcagQuickcheckOutput, 'billing'>> {
    const { violations, perRule, totalCount, truncated } = await runWcagRules(html);
    const $ = load(html);
    const pageTitle = $('title').first().text().replace(/\s+/g, ' ').trim() || null;
    const impactTotals = summarizeByImpact(perRule);
    const summary = {
        critical: impactTotals.critical,
        serious: impactTotals.serious,
        moderate: impactTotals.moderate,
        violations: totalCount,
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
        truncated,
        totalCount,
        disclaimer: WCAG_DISCLAIMER,
    };
}
