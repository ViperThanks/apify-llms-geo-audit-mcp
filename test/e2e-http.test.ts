import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHttpStandby, resolveBindHost, MCP_PATH, READINESS_HEADER, SESSION_HEADER, type StandbyHandle } from '../dist/http-standby.js';
import { createPpeMeter } from '../dist/billing/ppe.js';
import { createDefaultMcpServer } from '../dist/server.js';
import { ACTOR_REQUEST_ID_HEADER } from '../dist/billing/request-context.js';
import { PAGE_BROKEN, PAGE_CLEAN, ROBOTS_AI_ALLOW } from './helpers.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ACCEPT = 'application/json, text/event-stream';
const PROTOCOL = '2025-06-18';

function tempLog(t: TestContext): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'geo-http-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return path.join(dir, 'billing.jsonl');
}

async function startStandby(t: TestContext, jsonResponse = true): Promise<{ handle: StandbyHandle; billingLog: string }> {
    const billingLog = tempLog(t);
    const handle = await startHttpStandby({
        port: 0,
        host: '127.0.0.1',
        jsonResponse,
        meter: createPpeMeter({ isAtHome: false, logPath: billingLog }),
    });
    t.after(() => handle.close());
    assert.notEqual(handle.port, 3000, 'ephemeral port assigned');
    return { handle, billingLog };
}

function post(url: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
    return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: ACCEPT, ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
}

async function initialize(base: string): Promise<string> {
    const init = await post(`${base}${MCP_PATH}`, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'e2e-http', version: '1' } } });
    assert.equal(init.status, 200);
    const sessionId = init.headers.get(SESSION_HEADER);
    assert.ok(sessionId, 'Mcp-Session-Id header returned');
    return sessionId;
}

test('real HTTP standby: readiness probe, health, MCP initialize + tools/list + tools/call x4 over Streamable HTTP (JSON mode)', async (t) => {
    const { handle, billingLog } = await startStandby(t, true);
    const base = `http://127.0.0.1:${handle.port}`;

    const probe = await fetch(`${base}/`, { headers: { [READINESS_HEADER]: '1' } });
    assert.equal(probe.status, 200);
    const probeBody = (await probe.json()) as any;
    assert.equal(probeBody.status, 'ok');
    assert.equal(probeBody.probe, 'apify-readiness');
    assert.equal(probeBody.mcpPath, '/mcp');
    assert.deepEqual(probeBody.tools.sort(), ['audit_geo_ai_readiness', 'generate_llms_txt_and_teaser', 'quickcheck_wcag22_html']);
    assert.equal(probeBody.billingMode, 'dry-run');

    const landing = await fetch(`${base}/`);
    assert.equal(landing.status, 200);
    assert.equal(((await landing.json()) as any).probe, null);
    const head = await fetch(`${base}/`, { method: 'HEAD' });
    assert.equal(head.status, 200);

    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    const healthBody = (await health.json()) as any;
    assert.equal(healthBody.health, 'ok');
    assert.equal(healthBody.sessions, 0);
    assert.equal(healthBody.billing.events, 0);

    const missing = await fetch(`${base}/nope`);
    assert.equal(missing.status, 404);
    const options = await fetch(`${base}${MCP_PATH}`, { method: 'OPTIONS', headers: { origin: 'https://client.example' } });
    assert.equal(options.status, 204);
    assert.equal(options.headers.get('access-control-allow-origin'), 'https://client.example');

    const init = await post(`${base}${MCP_PATH}`, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'e2e-http', version: '1' } } });
    assert.equal(init.status, 200);
    assert.match(init.headers.get('content-type') ?? '', /application\/json/);
    const sessionId = init.headers.get(SESSION_HEADER) as string;
    const initBody = (await init.json()) as any;
    assert.equal(initBody.result.serverInfo.name, 'llms-geo-audit-mcp');
    assert.equal(handle.stats().sessions, 1);
    const H = { [SESSION_HEADER]: sessionId };

    const initialized = await fetch(`${base}${MCP_PATH}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: ACCEPT, ...H }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
    assert.ok(initialized.status === 202 || initialized.status === 200);

    const list = await post(`${base}${MCP_PATH}`, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, H);
    const listBody = (await list.json()) as any;
    assert.deepEqual(listBody.result.tools.map((x: any) => x.name).sort(), ['audit_geo_ai_readiness', 'generate_llms_txt_and_teaser', 'quickcheck_wcag22_html']);
    assert.ok(listBody.result.tools.every((x: any) => x.inputSchema && x.outputSchema));

    const geo = (await (await post(`${base}${MCP_PATH}`, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'audit_geo_ai_readiness', arguments: { baseUrl: 'https://northwind.example/', html: PAGE_BROKEN } } }, { ...H, [ACTOR_REQUEST_ID_HEADER]: 'tenant-7' })).json()) as any;
    assert.equal(geo.id, 3);
    assert.notEqual(geo.result.isError, true);
    assert.equal(geo.result.structuredContent.grade, 'F');
    assert.equal(geo.result.structuredContent.billing.events[0].eventName, 'tool-call-geo-audit');

    const wcag = (await (await post(`${base}${MCP_PATH}`, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'quickcheck_wcag22_html', arguments: { html: PAGE_CLEAN } } }, H)).json()) as any;
    assert.equal(wcag.result.structuredContent.wcagQuickScore, 100);
    assert.equal(wcag.result.structuredContent.billing.events[0].eventPriceUsd, 0.02);

    const generated = (await (await post(`${base}${MCP_PATH}`, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'generate_llms_txt_and_teaser', arguments: { baseUrl: 'https://northwind.example/', html: PAGE_CLEAN, robotsTxt: ROBOTS_AI_ALLOW } } }, H)).json()) as any;
    assert.equal(generated.result.structuredContent.scores.geoGrade, 'A');
    assert.equal(generated.result.structuredContent.billing.events[0].eventName, 'tool-call-llmsteaser-generate');

    // A loopback URL is refused by the SSRF guard inside a real MCP session (charged, returned as isError)
    const refused = (await (await post(`${base}${MCP_PATH}`, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'audit_geo_ai_readiness', arguments: { url: `http://127.0.0.1:${handle.port}/` } } }, H)).json()) as any;
    assert.notEqual(refused.result.isError, true, 'the GEO audit reports a refused fetch as a P0 finding instead of failing');
    assert.ok(refused.result.structuredContent.findings.some((f: any) => f.id === 'PAGE-FETCH-FAILED' && f.priority === 'P0'));
    assert.equal(refused.result.structuredContent.robots.status, 'error');

    // protocol errors: unknown session -> 404, missing session on non-initialize -> 400, missing Accept -> 406
    const unknown = await post(`${base}${MCP_PATH}`, { jsonrpc: '2.0', id: 7, method: 'tools/list', params: {} }, { [SESSION_HEADER]: 'not-a-session' });
    assert.equal(unknown.status, 404);
    const noSession = await fetch(`${base}${MCP_PATH}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: ACCEPT }, body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/list', params: {} }) });
    assert.equal(noSession.status, 400);
    const badAccept = await fetch(`${base}${MCP_PATH}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'text/plain' }, body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'initialize', params: {} }) });
    assert.equal(badAccept.status, 406);
    const badJson = await fetch(`${base}${MCP_PATH}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: ACCEPT }, body: 'not json' });
    assert.equal(badJson.status, 400);

    const healthAfter = (await (await fetch(`${base}/health`)).json()) as any;
    assert.equal(healthAfter.billing.events, 4);
    assert.deepEqual(healthAfter.billingEvents.map((e: any) => [e.eventName, e.count]).sort(), [['tool-call-geo-audit', 2], ['tool-call-llmsteaser-generate', 1], ['tool-call-wcag-quickcheck', 1]], 'health aggregates charges per event name');

    const del = await fetch(`${base}${MCP_PATH}`, { method: 'DELETE', headers: H });
    assert.ok(del.status === 200 || del.status === 204);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(handle.stats().sessions, 0);
    const afterDelete = await post(`${base}${MCP_PATH}`, { jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} }, H);
    assert.equal(afterDelete.status, 404);

    const lines = readFileSync(billingLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 4);
    assert.equal(lines.find((l) => l.eventName === 'tool-call-geo-audit').requestId, 'tenant-7', 'X-Actor-Request-ID propagated to the charge call');
    assert.equal(lines.find((l) => l.eventName === 'tool-call-wcag-quickcheck').requestId, undefined);
});

test('SSE mode: initialize and tools/call stream a single JSON-RPC response over text/event-stream', async (t) => {
    const { handle } = await startStandby(t, false);
    const base = `http://127.0.0.1:${handle.port}`;
    const init = await post(`${base}${MCP_PATH}`, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'e2e-sse', version: '1' } } });
    assert.equal(init.status, 200);
    assert.match(init.headers.get('content-type') ?? '', /text\/event-stream/);
    const sessionId = init.headers.get(SESSION_HEADER) as string;
    const dataLines = (await init.text()).split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5).trim()));
    assert.equal(dataLines.find((m) => m.id === 1).result.serverInfo.name, 'llms-geo-audit-mcp');

    const call = await post(`${base}${MCP_PATH}`, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'quickcheck_wcag22_html', arguments: { html: PAGE_BROKEN } } }, { [SESSION_HEADER]: sessionId });
    const messages = (await call.text()).split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5).trim()));
    assert.equal(messages.find((m) => m.id === 2).result.structuredContent.summary.violations, 23);
});

test('standalone SSE stream on GET /mcp, idle sweeper, close() release, bind-host resolution', async (t) => {
    const { handle } = await startStandby(t, true);
    const base = `http://127.0.0.1:${handle.port}`;
    const noSession = await fetch(`${base}${MCP_PATH}`, { headers: { accept: ACCEPT } });
    assert.equal(noSession.status, 400, 'GET /mcp without Mcp-Session-Id is rejected');
    const sessionId = await initialize(base);
    const controller = new AbortController();
    const stream = await fetch(`${base}${MCP_PATH}`, { headers: { accept: ACCEPT, [SESSION_HEADER]: sessionId }, signal: controller.signal });
    assert.equal(stream.status, 200, 'standalone SSE stream is offered even in JSON response mode');
    assert.match(stream.headers.get('content-type') ?? '', /text\/event-stream/);
    controller.abort();
    assert.equal(handle.stats().sessions, 1);
    await handle.close();
    assert.equal(handle.stats().sessions, 0, 'close() tears sessions down');
    const afterClose = await fetch(`${base}/health`).catch((error) => error);
    assert.ok(afterClose instanceof Error, 'server socket is closed');

    const sweeperLog = tempLog(t);
    const sweeper = await startHttpStandby({ port: 0, host: '127.0.0.1', jsonResponse: true, meter: createPpeMeter({ isAtHome: false, logPath: sweeperLog }), sessionIdleMs: 1, sweepIntervalMs: 40 });
    t.after(() => sweeper.close());
    await initialize(`http://127.0.0.1:${sweeper.port}`);
    assert.equal(sweeper.stats().sessions, 1);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(sweeper.stats().sessions, 0, 'idle session swept');

    const saved = { port: process.env.ACTOR_WEB_SERVER_PORT, host: process.env.GEO_MCP_HOST, home: process.env.APIFY_IS_AT_HOME };
    try {
        delete process.env.ACTOR_WEB_SERVER_PORT;
        delete process.env.GEO_MCP_HOST;
        delete process.env.APIFY_IS_AT_HOME;
        assert.equal(resolveBindHost(), '127.0.0.1', 'local development binds loopback');
        process.env.ACTOR_WEB_SERVER_PORT = '3000';
        assert.equal(resolveBindHost(), '0.0.0.0', 'ACTOR_WEB_SERVER_PORT contract binds all interfaces');
        process.env.GEO_MCP_HOST = '127.0.0.1';
        assert.equal(resolveBindHost(), '127.0.0.1', 'GEO_MCP_HOST wins over the platform contract');
        assert.equal(resolveBindHost('0.0.0.0'), '0.0.0.0', 'explicit option wins');
    } finally {
        for (const [key, value] of Object.entries({ ACTOR_WEB_SERVER_PORT: saved.port, GEO_MCP_HOST: saved.host, APIFY_IS_AT_HOME: saved.home })) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
});

async function freePort(): Promise<number> {
    const server: Server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return port;
}

async function waitForHealth(url: string, timeoutMs = 15_000): Promise<Response> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        try {
            const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
            if (response.ok) return response;
        } catch {
            /* not up yet */
        }
        if (Date.now() > deadline) throw new Error(`server did not become healthy: ${url}`);
        await new Promise((resolve) => setTimeout(resolve, 150));
    }
}

test('spawned dist/http-standby.js honours ACTOR_WEB_SERVER_PORT, serves the real MCP endpoint and exits 0 on SIGTERM', async (t) => {
    const port = await freePort();
    const child = spawn(process.execPath, [path.join(ROOT, 'dist', 'http-standby.js')], {
        cwd: ROOT,
        env: { ...process.env, APIFY_IS_AT_HOME: '0', ACTOR_WEB_SERVER_PORT: String(port), GEO_MCP_LOG_LEVEL: 'info' },
        stdio: ['ignore', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams;
    let stderr = '';
    let stdout = '';
    child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
    });
    child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
    });
    t.after(() => {
        if (child.exitCode === null) child.kill('SIGKILL');
    });
    const base = `http://127.0.0.1:${port}`;
    const health = await waitForHealth(`${base}/health`);
    const healthBody = (await health.json()) as any;
    assert.equal(healthBody.health, 'ok');
    assert.equal(healthBody.server, 'apify-llms-geo-audit-mcp');
    const landing = (await (await fetch(`${base}/`, { headers: { [READINESS_HEADER]: '1' } })).json()) as any;
    assert.equal(landing.probe, 'apify-readiness');
    assert.equal(landing.transport, 'streamable-http');

    const sessionId = await initialize(base);
    const call = (await (await post(`${base}${MCP_PATH}`, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'quickcheck_wcag22_html', arguments: { html: PAGE_BROKEN } } }, { [SESSION_HEADER]: sessionId })).json()) as any;
    assert.equal(call.result.structuredContent.summary.violations, 23);
    const del = await fetch(`${base}${MCP_PATH}`, { method: 'DELETE', headers: { [SESSION_HEADER]: sessionId } });
    assert.ok(del.status === 200 || del.status === 204);

    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    const code = await Promise.race([exited, new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000))]);
    assert.equal(code, 0, 'graceful SIGTERM shutdown');
    assert.match(stderr, /"message":"shutting down"/);
    assert.match(stderr, /listening",\"host\":\"0\.0\.0\.0\"/, 'ACTOR_WEB_SERVER_PORT binds 0.0.0.0');
    assert.equal(stdout, '', 'stdout stays silent in HTTP mode (logs go to stderr)');
});


/** 通过原始 TCP 发送畸形 HTTP request-target（fetch 会规范化路径，无法复现 `GET //`）。 */
function rawHttpRequest(port: number, raw: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const socket = connect(port, '127.0.0.1');
        let data = '';
        const timer = setTimeout(() => {
            socket.destroy();
            resolve(data);
        }, 3_000);
        socket.on('data', (chunk) => {
            data += chunk.toString('utf8');
        });
        socket.on('end', () => {
            clearTimeout(timer);
            resolve(data);
        });
        socket.on('error', (error) => {
            clearTimeout(timer);
            reject(error);
        });
        socket.write(raw);
    });
}

test('malformed request-targets (GET // and friends) return 400 and never crash the standby process (B1)', async (t) => {
    const { handle } = await startStandby(t, true);
    const base = `http://127.0.0.1:${handle.port}`;
    const targets = ['//', '//[::1', 'http://[::1', '//[', 'http://a b/', '//?x'];
    for (const target of targets) {
        const response = await rawHttpRequest(handle.port, `GET ${target} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
        assert.match(response, /^HTTP\/1\.1 400 /, `expected 400 for target ${target}, got: ${response.slice(0, 120)}`);
    }
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200, 'server is still alive after malformed request targets');
    assert.equal(((await health.json()) as any).health, 'ok');

    // 真实子进程同样不退出（覆盖 dist/http-standby.js 入口）
    const port = await freePort();
    const child = spawn(process.execPath, [path.join(ROOT, 'dist', 'http-standby.js')], {
        cwd: ROOT,
        env: { ...process.env, APIFY_IS_AT_HOME: '0', ACTOR_WEB_SERVER_PORT: String(port), GEO_MCP_LOG_LEVEL: 'error' },
        stdio: ['ignore', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams;
    t.after(() => {
        if (child.exitCode === null) child.kill('SIGKILL');
    });
    await waitForHealth(`http://127.0.0.1:${port}/health`);
    const crashed = await rawHttpRequest(port, 'GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    assert.match(crashed, /^HTTP\/1\.1 400 /);
    assert.equal(child.exitCode, null, 'process did not exit on GET //');
    const alive = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(alive.status, 200);
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    const code = await Promise.race([exited, new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000))]);
    assert.equal(code, 0);
});

test('session cap returns 503 and non-initialize POST without a session never instantiates a server (S2)', async (t) => {
    const billingLog = tempLog(t);
    let factories = 0;
    const handle = await startHttpStandby({
        port: 0,
        host: '127.0.0.1',
        jsonResponse: true,
        maxSessions: 2,
        meter: createPpeMeter({ isAtHome: false, logPath: billingLog }),
        serverFactory: (deps) => {
            factories += 1;
            return createDefaultMcpServer(deps);
        },
    });
    t.after(() => handle.close());
    const base = `http://127.0.0.1:${handle.port}`;

    const nonInit = await post(`${base}${MCP_PATH}`, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    assert.equal(nonInit.status, 400);
    assert.equal(factories, 0, 'rejected before creating McpServer/transport');
    assert.equal(handle.stats().sessions, 0);

    const first = await initialize(base);
    const second = await initialize(base);
    assert.ok(first && second && first !== second);
    assert.equal(factories, 2);
    assert.equal(handle.stats().sessions, 2);

    const third = await post(`${base}${MCP_PATH}`, { jsonrpc: '2.0', id: 3, method: 'initialize', params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'e2e-http', version: '1' } } });
    assert.equal(third.status, 503);
    assert.equal(third.headers.get('retry-after'), '1');
    const body = (await third.json()) as any;
    assert.match(body.error.message, /maximum 2 concurrent MCP sessions/);
    assert.equal(factories, 2, 'session cap rejects before instantiating another server');
    assert.equal(handle.stats().sessions, 2);
});

test('quickcheck on a large HTML payload yields the event loop: /health stays responsive and output is truncated (B2)', async (t) => {
    const { handle } = await startStandby(t, true);
    const base = `http://127.0.0.1:${handle.port}`;
    const sessionId = await initialize(base);
    const huge = `<!doctype html><html lang="en"><head><title>Large</title><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><main id="main"><h1>Large</h1>${'<img src="/x.png">'.repeat(8000)}</main></body></html>`;
    const callPromise = post(`${base}${MCP_PATH}`, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'quickcheck_wcag22_html', arguments: { html: huge, includePassed: false } } }, { [SESSION_HEADER]: sessionId });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const healthStarted = Date.now();
    const health = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1_500) });
    const healthLatency = Date.now() - healthStarted;
    assert.equal(health.status, 200, 'health endpoint answered while the quickcheck was running');
    assert.ok(healthLatency < 1_500, `/health took ${healthLatency}ms`);
    const body = (await (await callPromise).json()) as any;
    const out = body.result.structuredContent;
    assert.equal(out.summary.violations, 8000);
    assert.equal(out.totalCount, 8000);
    assert.equal(out.truncated, true);
    assert.ok(out.violations.length <= 500);
});
