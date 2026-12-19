import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createPpeMeter, defaultBillingLogPath, EVENT_PRICES_USD, PPE_EVENTS, type Charger } from '../dist/billing/ppe.js';
import { ACTOR_REQUEST_ID_HEADER, currentRequestId, requestIdFromHeaders, runWithRequestScope } from '../dist/billing/request-context.js';

const payPerEvent = JSON.parse(readFileSync(new URL('../.actor/pay_per_event.json', import.meta.url), 'utf8')) as { pricingInfos: Array<{ eventName: string; eventPriceUsd: number }> };

test('event names and prices match .actor/pay_per_event.json ($0.02 GEO, $0.02 WCAG, $0.03 generator)', () => {
    assert.equal(payPerEvent.pricingInfos.length, 3);
    for (const info of payPerEvent.pricingInfos) {
        assert.equal(EVENT_PRICES_USD[info.eventName as keyof typeof EVENT_PRICES_USD], info.eventPriceUsd, info.eventName);
    }
    assert.equal(PPE_EVENTS.geoAudit, 'tool-call-geo-audit');
    assert.equal(PPE_EVENTS.wcagQuickcheck, 'tool-call-wcag-quickcheck');
    assert.equal(PPE_EVENTS.llmsTeaser, 'tool-call-llmsteaser-generate');
    assert.equal(EVENT_PRICES_USD[PPE_EVENTS.geoAudit], 0.02);
    assert.equal(EVENT_PRICES_USD[PPE_EVENTS.wcagQuickcheck], 0.02);
    assert.equal(EVENT_PRICES_USD[PPE_EVENTS.llmsTeaser], 0.03);
});

test('dry-run mode records events as JSON-Lines telemetry without charging', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'geo-ppe-'));
    try {
        const file = path.join(dir, 'billing.jsonl');
        const meter = createPpeMeter({ isAtHome: false, logPath: file });
        assert.equal(meter.mode, 'dry-run');
        const a = await meter.chargeEvent(PPE_EVENTS.geoAudit);
        assert.equal(a.ok, true);
        assert.equal(a.mode, 'dry-run');
        assert.equal(a.chargedCount, 1);
        assert.equal(a.chargedUsd, null);
        assert.equal(a.eventPriceUsd, 0.02);
        const b = await meter.chargeEvent(PPE_EVENTS.llmsTeaser);
        assert.equal(b.eventPriceUsd, 0.03);
        const c = await meter.chargeEvent(PPE_EVENTS.wcagQuickcheck);
        const lines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
        assert.deepEqual(lines.map((l) => l.eventName), ['tool-call-geo-audit', 'tool-call-llmsteaser-generate', 'tool-call-wcag-quickcheck']);
        assert.ok(lines.every((l) => l.ts && l.mode === 'dry-run' && l.ok === true && l.chargedUsd === null));
        assert.deepEqual(meter.summary().map((e) => [e.eventName, e.count, e.chargedCount]), [
            [PPE_EVENTS.geoAudit, 1, 0],
            [PPE_EVENTS.llmsTeaser, 1, 0],
            [PPE_EVENTS.wcagQuickcheck, 1, 0],
        ]);
        assert.deepEqual(meter.totals(), { events: 3, charged: 0, failures: 0, usd: 0 });
        assert.equal(c.count, 1);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('apify mode charges through the injected charger with the X-Actor-Request-ID of the current request and reports USD', async () => {
    const calls: Array<{ eventName: string; count: number; requestId?: string }> = [];
    const charger: Charger = async (req) => {
        calls.push(req);
        return { chargedCount: req.count };
    };
    const meter = createPpeMeter({ isAtHome: true, charger, persist: false });
    assert.equal(meter.mode, 'apify');
    const outcome = await runWithRequestScope({ requestId: 'tenant-42' }, () => meter.chargeEvent(PPE_EVENTS.llmsTeaser));
    assert.equal(outcome.ok, true);
    assert.equal(outcome.chargedCount, 1);
    assert.equal(outcome.chargedUsd, 0.03);
    assert.equal(calls[0].requestId, 'tenant-42');
    assert.equal(currentRequestId(), undefined, 'scope does not leak');
    const two = await meter.chargeEvent(PPE_EVENTS.geoAudit, 2);
    assert.equal(two.chargedUsd, 0.04);
    assert.equal(calls[1].count, 2);
    assert.deepEqual(meter.totals(), { events: 2, charged: 3, failures: 0, usd: 0.07 });
});

test('partial charges and charger failures return ok=false instead of throwing', async () => {
    const partial = createPpeMeter({ isAtHome: true, charger: async () => ({ chargedCount: 0 }), persist: false });
    const p = await partial.chargeEvent(PPE_EVENTS.wcagQuickcheck);
    assert.equal(p.ok, false);
    assert.match(p.error ?? '', /partial charge/);
    assert.equal(p.chargedUsd, 0);

    const failing = createPpeMeter({ isAtHome: true, charger: async () => { throw new Error('payment required'); }, persist: false });
    const f = await failing.chargeEvent(PPE_EVENTS.geoAudit);
    assert.equal(f.ok, false);
    assert.equal(f.error, 'payment required');
    assert.equal(failing.totals().failures, 1);
});

test('request id extraction from headers and telemetry path override', async () => {
    assert.equal(requestIdFromHeaders({ [ACTOR_REQUEST_ID_HEADER]: 'abc' }), 'abc');
    assert.equal(requestIdFromHeaders({ 'X-Actor-Request-Id': ['x', 'y'] }), 'x');
    assert.equal(requestIdFromHeaders({ get: (name: string) => (name.toLowerCase() === ACTOR_REQUEST_ID_HEADER ? ' from-headers ' : null) }), 'from-headers');
    assert.equal(requestIdFromHeaders({}), undefined);
    const previous = process.env.GEO_MCP_BILLING_LOG;
    try {
        process.env.GEO_MCP_BILLING_LOG = path.join(tmpdir(), 'custom-billing.jsonl');
        assert.equal(defaultBillingLogPath(), path.resolve(process.env.GEO_MCP_BILLING_LOG));
        delete process.env.GEO_MCP_BILLING_LOG;
        assert.match(defaultBillingLogPath(), /apify-llms-geo-audit-mcp\/billing-dryrun\.jsonl$/);
    } finally {
        if (previous === undefined) delete process.env.GEO_MCP_BILLING_LOG;
        else process.env.GEO_MCP_BILLING_LOG = previous;
    }
    const broken = createPpeMeter({ isAtHome: false, logPath: path.join(tmpdir(), 'definitely', 'not', 'writable', 'x', 'billing.jsonl') });
    assert.equal((await broken.chargeEvent(PPE_EVENTS.wcagQuickcheck)).ok, true, 'telemetry write failures never break charging');
});
