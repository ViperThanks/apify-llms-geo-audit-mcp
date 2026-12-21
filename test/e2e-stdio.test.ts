import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { LLMS_VALID, PAGE_BROKEN, PAGE_CLEAN, ROBOTS_AI_ALLOW, ROBOTS_WILDCARD_BLOCK } from './helpers.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SERVER_ENTRY = path.join(ROOT, 'dist', 'stdio.js');

interface JsonRpcResponse {
    jsonrpc: '2.0';
    id?: number | string | null;
    result?: unknown;
    error?: { code: number; message: string; data?: unknown };
}

class StdioMcpClient {
    private nextId = 1;
    private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
    readonly stderrLines: string[] = [];
    private readonly rl;

    constructor(private readonly child: ChildProcessWithoutNullStreams, private readonly timeoutMs = 15_000) {
        this.rl = createInterface({ input: child.stdout });
        this.rl.on('line', (line) => this.onLine(line));
        child.stderr.on('data', (chunk: Buffer) => this.stderrLines.push(...chunk.toString('utf8').split('\n').filter(Boolean)));
    }

    private onLine(line: string): void {
        if (!line.trim()) return;
        let message: JsonRpcResponse;
        try {
            message = JSON.parse(line) as JsonRpcResponse;
        } catch {
            assert.fail(`non-JSON line on stdout: ${line}`);
            return;
        }
        if (typeof message.id === 'number') {
            const entry = this.pending.get(message.id);
            if (!entry) return;
            clearTimeout(entry.timer);
            this.pending.delete(message.id);
            if (message.error) entry.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
            else entry.resolve(message.result);
        }
    }

    request(method: string, params: Record<string, unknown> = {}): Promise<any> {
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`timeout waiting for response to ${method} (id ${id})`));
            }, this.timeoutMs);
            this.pending.set(id, { resolve, reject, timer });
            this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });
    }

    notify(method: string, params: Record<string, unknown> = {}): void {
        this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    }

    async close(): Promise<void> {
        this.child.stdin.end();
        await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
                this.child.kill('SIGKILL');
                resolve();
            }, 3000);
            this.child.once('exit', () => {
                clearTimeout(timer);
                resolve();
            });
        });
        this.rl.close();
    }
}

async function startServer(t: TestContext, env: Record<string, string>): Promise<StdioMcpClient> {
    const child = spawn(process.execPath, [SERVER_ENTRY], {
        cwd: ROOT,
        env: { ...process.env, APIFY_IS_AT_HOME: '0', GEO_MCP_LOG_LEVEL: 'error', ...env },
        stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams;
    const client = new StdioMcpClient(child);
    t.after(() => client.close());
    return client;
}

test('real stdio MCP roundtrip: initialize -> tools/list -> tools/call x3 with PPE metering', async (t) => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'geo-stdio-'));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const billingLog = path.join(tmp, 'billing.jsonl');
    const client = await startServer(t, { GEO_MCP_BILLING_LOG: billingLog });

    // 1. initialize
    const init = await client.request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'e2e-stdio-test', version: '1.0.0' },
    });
    assert.equal(init.protocolVersion, '2025-06-18');
    assert.equal(init.serverInfo.name, 'llms-geo-audit-mcp');
    assert.equal(init.serverInfo.version, '0.1.1');
    assert.ok(init.capabilities.tools, 'tools capability advertised');
    assert.ok(typeof init.instructions === 'string' && init.instructions.includes('audit_geo_ai_readiness'));
    client.notify('notifications/initialized');

    // 2. tools/list
    const tools = await client.request('tools/list');
    assert.deepEqual(tools.tools.map((x: any) => x.name).sort(), ['audit_geo_ai_readiness', 'generate_llms_txt_and_teaser', 'quickcheck_wcag22_html']);
    for (const tool of tools.tools) {
        assert.equal(tool.inputSchema.type, 'object');
        assert.ok(tool.outputSchema, `${tool.name} must publish an outputSchema for structured results`);
        assert.ok(tool.description.length > 200, `${tool.name} needs an agent-selectable description`);
        assert.equal(tool.annotations.readOnlyHint, true);
        assert.equal(tool.annotations.destructiveHint, false);
    }
    const geo = tools.tools.find((x: any) => x.name === 'audit_geo_ai_readiness');
    assert.deepEqual(Object.keys(geo.inputSchema.properties).sort(), ['baseUrl', 'html', 'llmsFullTxt', 'llmsTxt', 'maxBytes', 'robotsTxt', 'timeoutMs', 'url']);
    assert.equal(geo.annotations.openWorldHint, true, 'may fetch the page, robots.txt and llms.txt');
    assert.ok(/GPTBot/.test(geo.description) && /llmstxt\.org/.test(geo.description));
    const wcag = tools.tools.find((x: any) => x.name === 'quickcheck_wcag22_html');
    assert.deepEqual(Object.keys(wcag.inputSchema.properties).sort(), ['html', 'includePassed', 'maxBytes', 'timeoutMs', 'url']);
    assert.ok(/WCAG 2\.2 AA/.test(wcag.description) && /does not replace/.test(wcag.description));

    // 3a. GEO audit (offline fixture: wildcard robots block + broken page)
    const audited = await client.request('tools/call', { name: 'audit_geo_ai_readiness', arguments: { baseUrl: 'https://northwind.example/', html: PAGE_BROKEN, robotsTxt: ROBOTS_WILDCARD_BLOCK } });
    assert.notEqual(audited.isError, true, audited.content?.[0]?.text);
    assert.equal(audited.structuredContent.grade, 'F');
    assert.equal(audited.structuredContent.crawlerMatrix.length, 12);
    assert.ok(audited.structuredContent.findings.some((f: any) => f.id === 'ROBOTS-SEARCH-BLOCK-OAI-SEARCHBOT' && f.priority === 'P0'));
    assert.deepEqual(audited.structuredContent.billing, { mode: 'dry-run', chargedUsd: null, wouldChargeUsd: 0.02, events: [{ eventName: 'tool-call-geo-audit', count: 1, chargedCount: 1, eventPriceUsd: 0.02 }] });
    assert.equal(audited.content[0].type, 'text');
    assert.match(audited.content[0].text, /GEO audit for https:\/\/northwind\.example\/ \(offline\)/);
    assert.match(audited.content[0].text, /GEO score: \d+\/100 \(grade F\)/);

    // 3b. WCAG quick-check on the broken page, then on the clean page
    const wcagBroken = await client.request('tools/call', { name: 'quickcheck_wcag22_html', arguments: { html: PAGE_BROKEN } });
    assert.notEqual(wcagBroken.isError, true);
    assert.equal(wcagBroken.structuredContent.summary.violations, 23);
    assert.equal(wcagBroken.structuredContent.summary.critical, 10);
    assert.ok(wcagBroken.structuredContent.violations.every((v: any) => v.patch.after && v.criterion));
    assert.match(wcagBroken.structuredContent.disclaimer, /does not replace/);
    assert.deepEqual(wcagBroken.structuredContent.billing.events, [{ eventName: 'tool-call-wcag-quickcheck', count: 1, chargedCount: 1, eventPriceUsd: 0.02 }]);
    assert.match(wcagBroken.content[0].text, /WCAG quick score: \d+\/100/);
    const wcagClean = await client.request('tools/call', { name: 'quickcheck_wcag22_html', arguments: { html: PAGE_CLEAN, url: 'https://northwind.example/' } });
    assert.equal(wcagClean.structuredContent.wcagQuickScore, 100);
    assert.equal(wcagClean.structuredContent.passedRules.length, 15);
    assert.deepEqual(wcagClean.structuredContent.billing, { mode: 'dry-run', chargedUsd: null, wouldChargeUsd: 0.02, events: [{ eventName: 'tool-call-wcag-quickcheck', count: 1, chargedCount: 1, eventPriceUsd: 0.02 }] });
    assert.equal(wcagClean.structuredContent.target.mode, 'html', 'url only labels the report when html is given');

    // 3c. llms.txt draft + teaser on the clean page
    const generated = await client.request('tools/call', { name: 'generate_llms_txt_and_teaser', arguments: { baseUrl: 'https://northwind.example/', html: PAGE_CLEAN, robotsTxt: ROBOTS_AI_ALLOW, llmsTxt: LLMS_VALID } });
    assert.notEqual(generated.isError, true, generated.content?.[0]?.text);
    assert.match(generated.structuredContent.llmsTxt, /^# Northwind Analytics/);
    assert.equal(generated.structuredContent.scores.geoScore, 100);
    assert.equal(generated.content[0].text, generated.structuredContent.teaser);
    assert.deepEqual(generated.structuredContent.billing.events, [{ eventName: 'tool-call-llmsteaser-generate', count: 1, chargedCount: 1, eventPriceUsd: 0.03 }]);

    // 4. a live URL that the SSRF guard refuses is charged (charge happens before the work) and reported as a tool error
    const blocked = await client.request('tools/call', { name: 'quickcheck_wcag22_html', arguments: { url: 'http://127.0.0.1:9/' } });
    assert.equal(blocked.isError, true);
    assert.match(blocked.content[0].text, /loopback|not allowed/);
    assert.equal(blocked.structuredContent, undefined);

    // 5. schema violation -> Input validation error (handler never runs, nothing charged); unknown tool
    const invalid = await client.request('tools/call', { name: 'audit_geo_ai_readiness', arguments: {} });
    assert.equal(invalid.isError, true);
    assert.match(invalid.content[0].text, /Input validation error/);
    const both = await client.request('tools/call', { name: 'audit_geo_ai_readiness', arguments: { url: 'https://northwind.example/', html: PAGE_CLEAN } });
    assert.equal(both.isError, true);
    const unknownTool = await client.request('tools/call', { name: 'does_not_exist', arguments: {} });
    assert.equal(unknownTool.isError, true);

    // 6. PPE charge counts recorded by the dry-run meter (geo 1, wcag 3 incl. the SSRF-refused live call, generator 1)
    const lines = readFileSync(billingLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const counts: Record<string, number> = {};
    for (const line of lines) counts[line.eventName] = (counts[line.eventName] ?? 0) + 1;
    assert.deepEqual(counts, { 'tool-call-geo-audit': 1, 'tool-call-wcag-quickcheck': 3, 'tool-call-llmsteaser-generate': 1 });
    assert.ok(lines.every((l) => l.mode === 'dry-run' && l.ok === true && l.requestId === undefined));
    assert.ok(client.stderrLines.every((l) => !l.includes('ppe dry-run')), 'info-level logs are suppressed at error level; stdout carried only JSON-RPC');
});

test('stdio server answers odd protocol versions gracefully and shuts down cleanly when stdin closes', async (t) => {
    const client = await startServer(t, {});
    const init = await client.request('initialize', { protocolVersion: '1999-01-01', capabilities: {}, clientInfo: { name: 'x', version: '0' } });
    assert.ok(typeof init.protocolVersion === 'string');
    const exited = new Promise<number | null>((resolve) => client['child'].once('exit', resolve));
    client['child'].stdin.end();
    const code = await Promise.race([exited, new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000))]);
    assert.equal(code, 0, 'server exits cleanly when stdin closes');
});
