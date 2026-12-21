import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runWcagQuickcheck, runWcagRules, scoreFromPerRule, WCAG_DISCLAIMER, WCAG_MAX_VIOLATIONS, WCAG_MAX_VIOLATIONS_PER_RULE } from '../dist/wcag/quickcheck.js';
import { RULE_COUNT, WCAG_RULES } from '../dist/wcag/rules.js';
import { WcagQuickcheckOutputSchema } from '../dist/schemas.js';
import { PAGE_BROKEN, PAGE_CLEAN } from './helpers.js';

const doc = (body: string, head = '<meta name="viewport" content="width=device-width, initial-scale=1"><title>Test page</title>', lang = ' lang="en"'): string => `<!doctype html>\n<html${lang}>\n<head>\n${head}\n</head>\n<body>\n${body}\n</body>\n</html>\n`;

const inMain = (body: string): string => `<main id="main"><h1>Page heading</h1>${body}</main>`;
const inMainNoH1 = (body: string): string => `<main id="main">${body}</main>`;

async function idsOf(html: string): Promise<string[]> {
    return (await runWcagRules(html)).violations.map((v) => v.ruleId);
}

test('there are 15 rules, each mapped to an exact WCAG 2.2 success criterion', () => {
    assert.equal(RULE_COUNT, 15);
    const expected: Record<string, string> = {
        'html-lang': '3.1.1',
        'doc-title': '2.4.2',
        'viewport-zoom': '1.4.4',
        'img-alt': '1.1.1',
        'form-label': '3.3.2',
        'empty-links-buttons': '2.4.4',
        'positive-tabindex': '2.4.3',
        'clickable-div': '2.1.1',
        'main-landmark-skip': '2.4.1',
        'heading-order': '1.3.1',
        'iframe-title': '4.1.2',
        'duplicate-ids': '4.1.2',
        'link-text': '2.4.4',
        'table-headers': '1.3.1',
        'media-autoplay': '1.4.2',
    };
    for (const rule of WCAG_RULES) {
        assert.equal(rule.criterion, expected[rule.id], rule.id);
        assert.ok(rule.criterionTitle && rule.description && rule.name, rule.id);
        assert.ok(['A', 'AA'].includes(rule.level));
        assert.ok(['critical', 'serious', 'moderate'].includes(rule.impact));
    }
});

const cases: Array<{ id: string; criterion: string; bad: string; good: string; check?: (v: any) => void }> = [
    {
        id: 'html-lang',
        criterion: '3.1.1',
        bad: doc(inMain('<p>x</p>'), undefined, ''),
        good: doc(inMain('<p>x</p>'), undefined, ' lang="pt-BR"'),
        check: (v) => assert.match(v.patch.after, /^<html lang="en">/),
    },
    {
        id: 'doc-title',
        criterion: '2.4.2',
        bad: doc(inMain('<p>x</p>'), '<title>  </title>'),
        good: doc(inMain('<p>x</p>'), '<title>Dashboard — Acme</title>'),
        check: (v) => assert.match(v.patch.after, /^<title>Test page<\/title>|^<title>.*Site name<\/title>$/),
    },
    {
        id: 'viewport-zoom',
        criterion: '1.4.4',
        bad: doc(inMain('<p>x</p>'), '<title>t</title><meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">'),
        good: doc(inMain('<p>x</p>'), '<title>t</title><meta name="viewport" content="width=device-width, initial-scale=1">'),
        check: (v) => assert.equal(v.patch.after, '<meta name="viewport" content="width=device-width, initial-scale=1">'),
    },
    {
        id: 'img-alt',
        criterion: '1.1.1',
        bad: doc(inMain('<img src="/photos/IMG_1234.jpg"><img src="/a.png" alt="a.png"><img src="/b.png" alt="">')),
        good: doc(inMain('<img src="/photos/IMG_1234.jpg" alt="Team at the 2025 offsite"><img src="/deco.png" alt="">')),
        check: (v) => assert.match(v.message, /no alt attribute|filename or placeholder/),
    },
    {
        id: 'form-label',
        criterion: '3.3.2',
        bad: doc(inMain('<input type="email" name="email"><select name="s"><option>a</option></select><textarea></textarea><input type="hidden" name="csrf" value="1"><input type="submit" value="Go">')),
        good: doc(inMain('<label for="e">Email</label><input id="e" type="email"><label>Wrap <input name="w"></label><input aria-label="Search" name="q"><span id="l">Color</span><input aria-labelledby="l"><select aria-label="Plan"><option>a</option></select><textarea title="Notes"></textarea><input type="submit" value="Go">')),
        check: (v) => assert.match(v.patch.after, /^<label for="field-input-\d">Descriptive label<\/label>\n<input type="email" name="email" id="field-input-\d">$/),
    },
    {
        id: 'empty-links-buttons',
        criterion: '2.4.4',
        bad: doc(inMain('<a href="/x"></a><button type="button"><svg viewBox="0 0 1 1"></svg></button>')),
        good: doc(inMain('<a href="/x">Open report</a><button type="button" aria-label="Close">×</button><a href="/y"><img src="/i.png" alt="Product overview"></a><button type="button"><img src="/i.png" alt="More"></button>')),
        check: (v) => assert.match(v.patch.after, /aria-label="Descriptive (link destination|action)"/),
    },
    {
        id: 'positive-tabindex',
        criterion: '2.4.3',
        bad: doc(inMain('<a href="/a" tabindex="3">A</a><a href="/b" tabindex="0">B</a><button tabindex="-1">x</button>')),
        good: doc(inMain('<a href="/a">A</a><div tabindex="0">Custom widget</div><button tabindex="-1">x</button>')),
        check: (v) => assert.equal(v.patch.after, '<a href="/a" tabindex="0">'),
    },
    {
        id: 'clickable-div',
        criterion: '2.1.1',
        bad: doc(inMain('<div onclick="open()">Open</div><span onclick="a()">Go</span><a onclick="track()">Track</a><div role="button" onclick="x()">X</div>')),
        good: doc(inMain('<div role="button" tabindex="0" onclick="open()" onkeydown="if(event.key===\'Enter\'){this.click();}">Open</div><a href="/real" onclick="track()">Real link</a><button type="button" onclick="b()">Button</button>')),
        check: (v) => {
            assert.match(v.patch.after, /role="button" tabindex="0" onkeydown=/);
            assert.match(v.patch.note, /native <button>/);
        },
    },
    {
        id: 'main-landmark-skip',
        criterion: '2.4.1',
        bad: doc('<header><a href="/">Home</a></header><div id="content"><h1>Page</h1><p>no landmark</p></div>'),
        good: doc('<header><a href="/">Home</a></header><main id="main"><h1>Page</h1><p>content</p></main>'),
        check: (v) => assert.match(v.patch.after, /<a href="#main" class="skip-link">Skip to main content<\/a>/),
    },
    {
        id: 'heading-order',
        criterion: '1.3.1',
        bad: doc(inMainNoH1('<h1>Title</h1><h4>Jumped</h4><h2>Later</h2>')),
        good: doc(inMainNoH1('<h1>Title</h1><h2>Section</h2><h3>Sub</h3><h2>Another</h2>')),
        check: (v) => assert.equal(v.patch.after, '<h2>'),
    },
    {
        id: 'iframe-title',
        criterion: '4.1.2',
        bad: doc(inMain('<iframe src="https://embed.example/x"></iframe><iframe src="https://embed.example/y" title="iframe"></iframe>')),
        good: doc(inMain('<iframe src="https://embed.example/x" title="Newsletter signup form"></iframe>')),
        check: (v) => assert.equal(v.patch.after, '<iframe src="https://embed.example/x" title="Descriptive frame purpose">'),
    },
    {
        id: 'duplicate-ids',
        criterion: '4.1.2',
        bad: doc(inMain('<label for="email">Email</label><input id="email"><input id="email"><div id="email"></div>')),
        good: doc(inMain('<label for="email">Email</label><input id="email"><input id="email2" aria-labelledby="email">')),
        check: (v) => {
            assert.match(v.message, /Duplicate id="email" — breaks label\[for="email"\]/);
            assert.equal(v.patch.after, '<input id="email-2">');
        },
    },
    {
        id: 'link-text',
        criterion: '2.4.4',
        bad: doc(inMain('<p><a href="/guide">Click here</a> to learn. <a href="/blog">read more…</a> <a href="/z">here</a></p>')),
        good: doc(inMain('<p><a href="/guide">Read the getting-started guide</a> <a href="/blog" aria-label="Blog archive">read more</a> <a href="/z">Overview</a></p>')),
        check: (v) => assert.match(v.patch.note, /rewriting the visible text/),
    },
    {
        id: 'table-headers',
        criterion: '1.3.1',
        bad: doc(inMain('<table><tr><td>Starter</td><td>Growth</td></tr><tr><td>€0</td><td>€99</td></tr></table>')),
        good: doc(inMain('<table><caption>Plans</caption><tr><td>Starter</td><td>Growth</td></tr><tr><td>€0</td><td>€99</td></tr></table><table><tr><th scope="col">Plan</th></tr><tr><td>Starter</td></tr></table><table role="presentation"><tr><td>x</td></tr></table><table aria-label="Pricing"><tr><td>€0</td><td>€99</td></tr></table>')),
        check: (v) => assert.match(v.patch.after, /<caption>Table purpose<\/caption>\s*<tr><th scope="col">Header<\/th><th scope="col">Header<\/th><\/tr>/),
    },
    {
        id: 'media-autoplay',
        criterion: '1.4.2',
        bad: doc(inMain('<video autoplay src="/v.mp4"></video><audio autoplay src="/a.mp3"></audio>')),
        good: doc(inMain('<video autoplay muted loop src="/v.mp4"></video><video autoplay controls src="/v2.mp4"></video><audio controls src="/a.mp3"></audio><video src="/v3.mp4"></video>')),
        check: (v) => assert.match(v.patch.after, /^<(video autoplay src="\/v\.mp4" muted|audio src="\/a\.mp3")>/),
    },
];

for (const ruleCase of cases) {
    test(`rule ${ruleCase.id} (${ruleCase.criterion}): positive case triggers exactly this criterion with a copy-paste patch`, async () => {
        const { violations, perRule } = await runWcagRules(ruleCase.bad);
        const mine = violations.filter((v) => v.ruleId === ruleCase.id);
        assert.ok(mine.length > 0, `expected ${ruleCase.id} to trigger; got ${violations.map((v) => v.ruleId).join(', ')}`);
        assert.ok(mine.every((v) => v.criterion === ruleCase.criterion));
        assert.ok(mine.every((v) => v.patch.before.startsWith('<') && v.patch.after.startsWith('<') && v.patch.note.length > 0), 'patch has before/after/note');
        assert.ok(mine.every((v) => v.selector.length > 0 && v.line !== null && v.line > 0 && v.snippet.length > 0), 'selector, line and snippet present');
        assert.equal(perRule.find((r) => r.rule.id === ruleCase.id)?.count, mine.length);
        ruleCase.check?.(mine[0]);
        const others = [...new Set(violations.map((v) => v.ruleId))].filter((id) => id !== ruleCase.id);
        assert.deepEqual(others, [], `only ${ruleCase.id} should trigger, also got: ${others.join(', ')}`);
    });

    test(`rule ${ruleCase.id} (${ruleCase.criterion}): negative case does not trigger`, async () => {
        const ids = await idsOf(ruleCase.good);
        assert.ok(!ids.includes(ruleCase.id), `${ruleCase.id} must not trigger on accessible HTML`);
        assert.deepEqual(ids, [], `clean snippet should have no violations, got: ${ids.join(', ')}`);
    });
}

test('skipped heading level and missing h1 are both reported under 1.3.1', async () => {
    const { violations } = await runWcagRules(doc('<h2>No h1 above</h2><h4>skip</h4>'));
    const headings = violations.filter((v) => v.ruleId === 'heading-order');
    assert.equal(headings.length, 2);
    assert.ok(headings.some((v) => /No <h1>/.test(v.message)));
    assert.ok(headings.some((v) => /h2 to h4/.test(v.message)));
    assert.equal(headings.find((v) => /h2 to h4/.test(v.message))?.patch.after, '<h3>');
});

test('clean accessible page: score 100, zero violations, all 15 rules passed, disclaimer present, output validates against the schema', async () => {
    const result = await runWcagQuickcheck(PAGE_CLEAN, { url: 'https://northwind.example/', mode: 'html' });
    assert.equal(result.violations.length, 0, result.violations.map((v) => `${v.ruleId}: ${v.message}`).join('\n'));
    assert.equal(result.wcagQuickScore, 100);
    assert.deepEqual(result.summary, { critical: 0, serious: 0, moderate: 0, violations: 0, rulesTriggered: 0, rulesChecked: 15 });
    assert.equal(result.passedRules.length, 15);
    assert.equal(result.target.pageTitle, 'Northwind Analytics — Real-time product analytics for SaaS teams');
    assert.equal(result.target.mode, 'html');
    assert.equal(result.disclaimer, WCAG_DISCLAIMER);
    assert.match(result.disclaimer, /complements — does not replace — manual keyboard/);
    assert.match(result.disclaimer, /screen-reader/);
    const validated = WcagQuickcheckOutputSchema.safeParse({ ...result, billing: { mode: 'dry-run', chargedUsd: null, wouldChargeUsd: 0, events: [] } });
    assert.equal(validated.success, true, validated.error?.message);
    const hidden = await runWcagQuickcheck(PAGE_CLEAN, { mode: 'html', includePassed: false });
    assert.equal(hidden.passedRules.length, 0);
});

test('broken page: every expected rule fires, violations are sorted critical → serious → moderate and lines map to the source', async () => {
    const result = await runWcagQuickcheck(PAGE_BROKEN, { url: 'https://northwind.example/', mode: 'live' });
    const byRule = new Map<string, typeof result.violations>();
    for (const v of result.violations) byRule.set(v.ruleId, [...(byRule.get(v.ruleId) ?? []), v]);
    const expected: Record<string, number> = { 'html-lang': 1, 'doc-title': 1, 'viewport-zoom': 1, 'img-alt': 2, 'form-label': 4, 'empty-links-buttons': 1, 'positive-tabindex': 1, 'clickable-div': 3, 'main-landmark-skip': 1, 'heading-order': 1, 'iframe-title': 1, 'duplicate-ids': 1, 'link-text': 2, 'table-headers': 1, 'media-autoplay': 2 };
    for (const [ruleId, count] of Object.entries(expected)) {
        assert.equal(byRule.get(ruleId)?.length, count, `${ruleId}: ${byRule.get(ruleId)?.map((v) => v.message).join(' | ')}`);
    }
    assert.equal(result.summary.violations, Object.values(expected).reduce((a, b) => a + b, 0));
    assert.equal(result.summary.critical, 10);
    assert.equal(result.summary.serious, 10);
    assert.equal(result.summary.moderate, 3);
    assert.equal(result.summary.rulesTriggered, 15);
    assert.equal(result.passedRules.length, 0);
    assert.ok(result.wcagQuickScore < 10);
    const impacts = result.violations.map((v) => v.impact);
    assert.deepEqual([...new Set(impacts)], ['critical', 'serious', 'moderate'], 'sorted by impact');
    const img = byRule.get('img-alt')?.[0];
    assert.equal(img?.line, 18, 'line number points at the raw <img> in the fixture');
    assert.equal(img?.patch.before, '<img src="/img/IMG_1234.jpg">');
    assert.equal(img?.selector, '#content > img:nth-of-type(1)');
    const label = byRule.get('form-label')?.[0];
    assert.match(label?.patch.after, /<label for="field-input-1">Descriptive label<\/label>\n<input type="email" name="email" placeholder="Email" id="field-input-1">/);
    const dup = byRule.get('duplicate-ids')?.[0];
    assert.equal(dup?.patch.before, '<p id="dup">');
    assert.equal(dup?.line, 39);
});

test('score formula: per-rule weight scaled by instance count, capped at 3x, never below 0', async () => {
    const one = await runWcagRules(doc(inMain('<p>x</p>'), undefined, ''));
    assert.equal(scoreFromPerRule(one.perRule), 90, 'one serious rule');
    const twoCritical = await runWcagRules(doc(inMain('<img src="/x.png"><input name="q">')));
    assert.equal(scoreFromPerRule(twoCritical.perRule), 60);
    const many = await runWcagRules(doc(inMain('<img src="/1.png"><img src="/2.png"><img src="/3.png"><img src="/4.png"><img src="/5.png"><img src="/6.png"><img src="/7.png">')));
    assert.equal(many.perRule.find((r) => r.rule.id === 'img-alt')?.count, 7);
    assert.equal(scoreFromPerRule(many.perRule), 100 - 20 * 3, '7 instances cap at 3x the critical weight');
});


test('selector injection: ids containing quotes do not crash form-label or duplicate-ids rules', async () => {
    const html = doc(inMain(`<input id='a"b' type="text"><p id='q"r'>first</p><p id='q"r'>second</p>`));
    const { violations } = await runWcagRules(html);
    const formLabel = violations.filter((v) => v.ruleId === 'form-label');
    assert.equal(formLabel.length, 1, 'quoted id without matching label still reports instead of throwing');
    assert.match(formLabel[0].message, /has no associated label/);
    const dups = violations.filter((v) => v.ruleId === 'duplicate-ids');
    assert.equal(dups.length, 1);
    assert.match(dups[0].message, /Duplicate id="q"r"/);
    assert.ok(dups[0].patch.after.startsWith('<p id="q&quot;r-2">'));
    // 带引号的 id 也能通过属性相等匹配到 label[for]
    const labelled = await runWcagRules(doc(inMain(`<label for='a"b'>Quoted</label><input id='a"b' type="text">`)));
    assert.equal(labelled.violations.filter((v) => v.ruleId === 'form-label').length, 0);
});

test('line numbers and patch.before skip HTML comments and raw-text script contents (S6)', async () => {
    const html = [
        '<!doctype html>',
        '<html lang="en">',
        '<head><title>Line test</title><meta name="viewport" content="width=device-width, initial-scale=1"></head>',
        '<body>',
        '<!-- <img src="/commented.png"> -->',
        '<script>const template = "<img src=\\"/scripted.png\\">";</script>',
        '<main id="main"><h1>Heading</h1>',
        '    <IMG SRC="/real.png">',
        '</main>',
        '</body>',
        '</html>',
    ].join('\n');
    const { violations } = await runWcagRules(html);
    const img = violations.filter((v) => v.ruleId === 'img-alt');
    assert.equal(img.length, 1);
    assert.equal(img[0].line, 8, 'line points at the real <img>, not the commented/scripted ones');
    assert.equal(img[0].patch.before, '<IMG SRC="/real.png">');
});

test('large input: violations are capped per rule and overall, while summary and totalCount keep full counts (B2)', async () => {
    const count = 1200;
    const imgs = Array.from({ length: count }, (_, i) => `<img src="/i-${i}.png">`).join('');
    const html = doc(inMain(imgs));
    const result = await runWcagQuickcheck(html, { mode: 'html', includePassed: false });
    assert.equal(result.summary.violations, count, 'summary counts all violations');
    assert.equal(result.totalCount, count);
    assert.equal(result.truncated, true);
    assert.ok(result.violations.length <= WCAG_MAX_VIOLATIONS);
    assert.equal(result.violations.filter((v) => v.ruleId === 'img-alt').length, WCAG_MAX_VIOLATIONS_PER_RULE);
    assert.equal(result.summary.critical, count);
    assert.equal(result.wcagQuickScore, 40, 'score still uses full per-rule count (3x cap on critical 20)');
    const small = await runWcagQuickcheck(PAGE_CLEAN, { mode: 'html' });
    assert.equal(small.truncated, false);
    assert.equal(small.totalCount, 0);
});


test('S6 residual N1: a tag discarded by parse5 inside <select> must not shift the real image line/patch.before', async () => {
    const html = [
        '<!doctype html>',
        '<html lang="en">',
        '<head><title>Select test</title><meta name="viewport" content="width=device-width, initial-scale=1"></head>',
        '<body>',
        '<main id="main"><h1>Heading</h1>',
        '<select name="pick">',
        '  <option>One</option>',
        '  <img src="/sel.png">',
        '</select>',
        '<img src="/real7.png">',
        '</main>',
        '</body>',
        '</html>',
    ].join('\n');
    const { violations } = await runWcagRules(html);
    const imgs = violations.filter((v) => v.ruleId === 'img-alt');
    assert.equal(imgs.length, 1, 'parse5 drops the img inside <select>; only the real image remains in the DOM');
    assert.equal(imgs[0].patch.before, '<img src="/real7.png">', 'patch.before comes from the DOM element, never the discarded tag');
    assert.ok(!imgs[0].patch.before.includes('/sel.png'));
    assert.notEqual(imgs[0].line, 8, 'must not report the discarded img line');
    assert.ok(imgs[0].line === null || (html.split('\n')[imgs[0].line - 1] ?? '').includes('src="/real7.png"'), 'when a line is reported it must point at the real image');
});

test('S6 residual N1: svg > title parses child markup as elements, keeping both img line numbers and patch.before aligned', async () => {
    const html = [
        '<!doctype html>',
        '<html lang="en">',
        '<head><title>SVG title test</title><meta name="viewport" content="width=device-width, initial-scale=1"></head>',
        '<body>',
        '<main id="main"><h1>Heading</h1>',
        '<svg>',
        '  <title>',
        '    <img src="/svt.png">',
        '  </title>',
        '</svg>',
        '<img src="/real8.png">',
        '</main>',
        '</body>',
        '</html>',
    ].join('\n');
    const { violations } = await runWcagRules(html);
    const imgs = violations.filter((v) => v.ruleId === 'img-alt');
    assert.equal(imgs.length, 2);
    const lines = html.split('\n');
    for (const violation of imgs) {
        const src = /src="([^"]+)"/.exec(violation.message)?.[1];
        assert.ok(src, `message should carry the img src: ${violation.message}`);
        assert.equal(violation.patch.before, `<img src="${src}">`, 'patch.before must match the element in the message');
        assert.ok(violation.line !== null, 'svg > title elements must still be locatable');
        assert.ok((lines[violation.line - 1] ?? '').includes(`src="${src}"`), `line ${violation.line} should point at ${src}`);
    }
    assert.deepEqual(imgs.map((v) => v.line), [8, 11]);
});
