import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeLlmsFull, parseLlmsTxt } from '../dist/geo/llmstxt.js';
import { LLMS_MALFORMED, LLMS_VALID } from './helpers.js';

test('missing llms.txt: no H1, not compliant, grade F, 0 points, issue list names the missing H1 and summary', () => {
    const analysis = parseLlmsTxt('');
    assert.equal(analysis.h1, null);
    assert.equal(analysis.h1Count, 0);
    assert.equal(analysis.summary, null);
    assert.equal(analysis.compliant, false);
    assert.equal(analysis.grade, 'F');
    assert.equal(analysis.points, 0);
    assert.ok(analysis.specIssues.some((i) => /missing H1/.test(i)));
    assert.ok(analysis.specIssues.some((i) => /missing blockquote summary/.test(i)));
    assert.equal(analysis.sections.length, 0);
    assert.equal(analysis.totalLinks, 0);
});

test('malformed llms.txt: H3, bare URL, link outside a section and free text are reported; not compliant', () => {
    const analysis = parseLlmsTxt(LLMS_MALFORMED);
    assert.equal(analysis.h1Count, 0);
    assert.equal(analysis.compliant, false);
    assert.equal(analysis.totalLinks, 1);
    assert.equal(analysis.topLevelLinks.length, 1, 'the single link sits outside any H2 section');
    assert.ok(analysis.specIssues.some((i) => /H3\+ heading/.test(i)));
    assert.ok(analysis.specIssues.some((i) => /bare URL/.test(i)));
    assert.ok(analysis.specIssues.some((i) => /no H2 sections/.test(i)));
    assert.ok(analysis.freeTextLines >= 2);
    assert.ok(analysis.points < 10);
    assert.equal(analysis.grade, 'F');
});

test('valid spec-compliant llms.txt: H1, blockquote summary, H2 sections with described links, grade A', () => {
    const analysis = parseLlmsTxt(LLMS_VALID);
    assert.equal(analysis.h1, 'Northwind Analytics');
    assert.equal(analysis.h1Count, 1);
    assert.match(analysis.summary ?? '', /^Northwind Analytics gives product teams/);
    assert.deepEqual(
        analysis.sections.map((s) => [s.heading, s.optional, s.links.length]),
        [
            ['Docs', false, 2],
            ['Pricing', false, 1],
            ['Product', false, 1],
            ['Optional', false, 1],
        ],
    );
    assert.equal(analysis.totalLinks, 5);
    assert.equal(analysis.describedLinks, 5);
    assert.equal(analysis.freeTextLines, 0);
    assert.equal(analysis.compliant, true);
    assert.equal(analysis.points, 25);
    assert.equal(analysis.grade, 'A');
    assert.deepEqual(analysis.specIssues, []);
    const docs = analysis.sections[0].links[0];
    assert.equal(docs.label, 'Getting started');
    assert.equal(docs.href, 'https://northwind.example/docs/getting-started');
    assert.match(docs.description ?? '', /2 KB snippet/);
});

test('(optional) section marker is recognised and stripped from the heading; second H1 and long summaries are flagged', () => {
    const analysis = parseLlmsTxt('# Title\n\n> Summary.\n\n## Legal (optional)\n\n- [Terms](/terms): terms\n\n# Second title\n\n');
    assert.equal(analysis.h1Count, 2);
    assert.equal(analysis.sections[0].heading, 'Legal');
    assert.equal(analysis.sections[0].optional, true);
    assert.ok(analysis.specIssues.some((i) => /more than one H1/.test(i)));
    assert.equal(analysis.compliant, false);

    const long = parseLlmsTxt(`# T\n\n> ${'x'.repeat(400)}\n\n## Docs\n\n- [D](/d): d\n`);
    assert.ok(long.specIssues.some((i) => /under 300/.test(i)));
    assert.equal(long.points, 8 + 3 + 4 + 3 + 2 + 2);
    const undescribed = parseLlmsTxt('# T\n\n> S.\n\n## Docs\n\n- [D](/d)\n- [E](/e)\n');
    assert.equal(undescribed.describedLinks, 0);
    assert.equal(undescribed.compliant, true);
    assert.equal(undescribed.grade, 'B', 'compliant but below grade A without link descriptions');
    assert.ok(undescribed.specIssues.some((i) => /lack a ": description"/.test(i)));
});

test('llms-full.txt status detection', () => {
    assert.deepEqual(analyzeLlmsFull(null, 'https://northwind.example/llms-full.txt', 404), { present: false, url: 'https://northwind.example/llms-full.txt', httpStatus: 404, bytes: 0, h1: null, isMarkdown: false });
    const full = analyzeLlmsFull('# Northwind full docs\n\nEverything in markdown.\n', 'https://northwind.example/llms-full.txt', 200);
    assert.equal(full.present, true);
    assert.equal(full.h1, 'Northwind full docs');
    assert.equal(full.isMarkdown, true);
    assert.ok(full.bytes > 0);
    assert.equal(analyzeLlmsFull('', 'https://northwind.example/llms-full.txt', 200).present, false);
});
