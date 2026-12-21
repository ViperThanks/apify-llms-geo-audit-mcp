#!/usr/bin/env node
/**
 * Docker smoke test for the Standby-mode MCP server image — the `docker-smoke` job in .github/workflows/ci.yml
 * and `npm run smoke:docker` both run this script against a freshly built image.
 *
 *   node scripts/docker-smoke.mjs [image-ref] [--name <container-name>]      image defaults to mcp-smoke:ci
 *
 * The container is started on an ephemeral loopback port (`-p 127.0.0.1::3000`, ACTOR_WEB_SERVER_PORT=3000,
 * dry-run billing) and every check talks to the real HTTP surface — nothing is mocked:
 *   a) GET  /      with the Apify readiness probe header                       -> 200
 *   b) GET  /health                                                             -> 200
 *   c) POST /mcp    initialize                                                  -> 200 + Mcp-Session-Id
 *   d) POST /mcp    tools/list + real tools/call                               -> 200, dry-run billing telemetry incremented
 *   e) adversarial input (malformed JSON-RPC, malformed request-target `GET //`, missing Accept header,
 *      loopback and link-local URLs aimed at the container itself and at the cloud metadata address) is
 *      rejected by the SSRF guard / HTTP parser without the server ever crashing, and the server keeps serving
 * The container is removed in a `finally` block (also when an assertion fails); the exit code is 1 on the first failure.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { connect } from 'node:net';

// ── arguments ─────────────────────────────────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
let NAME = `mcp-smoke-${process.pid}`;
const positional = [];
for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--name') NAME = argv[i + 1] ?? NAME;
    else if (argv[i - 1] !== '--name') positional.push(argv[i]);
}
const IMAGE = positional[0] ?? 'mcp-smoke:ci';

const CONTAINER_PORT = 3000;
const MCP_PATH = '/mcp';
const READINESS_HEADER = 'x-apify-container-server-readiness-probe';
const SESSION_HEADER = 'mcp-session-id';
const ACCEPT = 'application/json, text/event-stream';
const PROTOCOL_VERSION = '2025-06-18';
/** Absolute home directories must never show up in the container logs. */
const HOST_PATH = /\/(?:Users|home)\/[A-Za-z0-9_.-]+\//;
/** Link-local cloud metadata address — every SSRF guard must refuse it. */
const METADATA_URL = 'http://169.254.169.254/latest/meta-data/';

const PACKAGE_NAME = 'apify-llms-geo-audit-mcp';
const SERVER_NAME = 'llms-geo-audit-mcp';
const TOOLS = ['audit_geo_ai_readiness', 'generate_llms_txt_and_teaser', 'quickcheck_wcag22_html'];
const EVENT = { geo: 'tool-call-geo-audit', wcag: 'tool-call-wcag-quickcheck', generate: 'tool-call-llmsteaser-generate' };
const SITE = 'https://smoke.example/';

/** Small page with a handful of deterministic WCAG 2.2 AA violations (no lang, empty title, no alt, unlabeled input, ...). */
const PAGE = [
    '<!doctype html>',
    '<html>',
    '<head>',
    '    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">',
    '    <title></title>',
    '</head>',
    '<body>',
    '    <img src="/img/hero.png">',
    '    <form action="/signup" method="post"><input type="email" name="email"></form>',
    '    <a href="/go"></a>',
    '    <span onclick="menu.open()">Menu</span>',
    '    <p>Read <a href="/guide">click here</a>.</p>',
    '    <table><tr><td>Starter</td><td>Growth</td></tr></table>',
    '</body>',
    '</html>',
].join('\n');
const ROBOTS_BLOCK_ALL = 'User-agent: *\nDisallow: /';
const ROBOTS_ALLOW_ALL = 'User-agent: *\nAllow: /';

// ── helpers ───────────────────────────────────────────────────────────────────────────────────────────────────
function docker(args, timeoutMs = 30_000) {
    const result = spawnSync('docker', args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
    if (result.error) throw result.error;
    return result;
}

let passed = 0;
async function check(label, fn) {
    await fn();
    passed += 1;
    console.log(`[ok]   ${label}`);
}

/** Host port Docker published for the container (polls briefly: the daemon may register the mapping a moment after `run -d`). */
async function publishedPort(timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs;
    let last = '';
    while (Date.now() < deadline) {
        const out = docker(['port', NAME, `${CONTAINER_PORT}/tcp`]);
        const port = out.status === 0 ? /127\.0\.0\.1:(\d+)/.exec(out.stdout)?.[1] : undefined;
        if (port) return port;
        last = (out.status === 0 ? out.stdout : out.stderr).trim();
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`no published host port for ${NAME}:${CONTAINER_PORT}/tcp (${last})`);
}

async function waitForHealth(base, timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    let lastError = '';
    while (Date.now() < deadline) {
        try {
            const response = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2000) });
            if (response.ok) return response;
            lastError = `HTTP ${response.status}`;
        } catch (error) {
            lastError = error instanceof Error ? error.message : String(error);
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`container did not become healthy within ${timeoutMs}ms (${lastError})`);
}

function post(base, body, headers = {}) {
    const init = { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), signal: AbortSignal.timeout(15_000) };
    return fetch(`${base}${MCP_PATH}`, { ...init, headers: { 'content-type': 'application/json', accept: ACCEPT, ...headers } });
}

/** 发送原始 HTTP 请求（fetch 会规范化 `//` 等畸形 request-target，必须走 TCP 才能覆盖 B1）。 */
function rawHttpRequest(port, raw) {
    return new Promise((resolve, reject) => {
        const socket = connect(port, '127.0.0.1');
        let data = '';
        const timer = setTimeout(() => {
            socket.destroy();
            resolve(data);
        }, 5_000);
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

const json = async (response) => response.json();

// ── main ──────────────────────────────────────────────────────────────────────────────────────────────────────
let failed = false;
try {
    const run = docker(['run', '-d', '--name', NAME, '-p', '127.0.0.1::3000', '-e', 'ACTOR_WEB_SERVER_PORT=3000', '-e', 'APIFY_IS_AT_HOME=0', IMAGE], 60_000);
    assert.equal(run.status, 0, `docker run failed:\n${run.stderr}`);

    const port = await publishedPort();
    const base = `http://127.0.0.1:${port}`;
    console.log(`Smoke-testing image ${IMAGE} as container ${NAME} at ${base}`);

    const health = await waitForHealth(base);

    // a) readiness probe — what Apify sends before routing traffic to a Standby actor
    await check('GET / with the readiness probe header returns 200 and advertises the tools', async () => {
        const response = await fetch(`${base}/`, { headers: { [READINESS_HEADER]: '1' } });
        assert.equal(response.status, 200);
        const body = await json(response);
        assert.equal(body.status, 'ok');
        assert.equal(body.probe, 'apify-readiness');
        assert.equal(body.server, PACKAGE_NAME);
        assert.equal(body.transport, 'streamable-http');
        assert.equal(body.mcpPath, MCP_PATH);
        assert.equal(body.billingMode, 'dry-run');
        assert.deepEqual([...body.tools].sort(), TOOLS);
    });

    // b) health before any session
    await check('GET /health returns 200 with zero sessions and zero billed events', async () => {
        assert.equal(health.status, 200);
        const body = await json(health);
        assert.equal(body.health, 'ok');
        assert.equal(body.sessions, 0);
        assert.equal(body.billing.events, 0);
        assert.equal(body.billing.charged, 0);
    });

    // c) initialize
    let sessionId;
    await check('POST /mcp initialize returns 200 and a Mcp-Session-Id header', async () => {
        const response = await post(base, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'docker-smoke', version: '1' } } });
        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-type') ?? '', /application\/json/);
        sessionId = response.headers.get(SESSION_HEADER);
        assert.ok(sessionId, 'Mcp-Session-Id header returned');
        const body = await json(response);
        assert.equal(body.jsonrpc, '2.0');
        assert.equal(body.id, 1);
        assert.equal(body.result.protocolVersion, PROTOCOL_VERSION);
        assert.equal(body.result.serverInfo.name, SERVER_NAME);
        assert.ok(body.result.capabilities.tools);
    });
    const H = { [SESSION_HEADER]: sessionId };

    // d) tools/list + real tools/call
    await check('POST /mcp tools/list returns 200 with the three tools and their schemas', async () => {
        const response = await post(base, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, H);
        assert.equal(response.status, 200);
        const body = await json(response);
        assert.equal(body.id, 2);
        assert.deepEqual(body.result.tools.map((tool) => tool.name).sort(), TOOLS);
        for (const tool of body.result.tools) {
            assert.equal(tool.inputSchema.type, 'object', `${tool.name} inputSchema`);
            assert.ok(tool.outputSchema, `${tool.name} outputSchema`);
            assert.equal(tool.annotations.readOnlyHint, true);
        }
    });

    await check('tools/call quickcheck_wcag22_html returns a real 15-rule report and bills one event', async () => {
        const response = await post(base, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'quickcheck_wcag22_html', arguments: { html: PAGE, includePassed: false } } }, { ...H, 'x-actor-request-id': 'smoke-tenant' });
        assert.equal(response.status, 200);
        const body = await json(response);
        assert.equal(body.id, 3);
        assert.notEqual(body.result.isError, true, body.result.content?.[0]?.text);
        const out = body.result.structuredContent;
        assert.equal(out.target.mode, 'html');
        assert.equal(out.summary.rulesChecked, 15);
        assert.ok(out.summary.violations >= 5 && out.summary.critical >= 1, `violations=${out.summary.violations} critical=${out.summary.critical}`);
        assert.ok(out.violations.every((v) => v.patch.after && v.criterion));
        assert.deepEqual(out.billing, { mode: 'dry-run', chargedUsd: null, wouldChargeUsd: 0.02, events: [{ eventName: EVENT.wcag, count: 1, chargedCount: 1, eventPriceUsd: 0.02 }] });
        assert.match(body.result.content[0].text, /WCAG quick score: \d+\/100/);
    });

    await check('tools/call audit_geo_ai_readiness (offline) and generate_llms_txt_and_teaser succeed', async () => {
        const audit = await json(await post(base, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'audit_geo_ai_readiness', arguments: { baseUrl: SITE, html: PAGE, robotsTxt: ROBOTS_BLOCK_ALL } } }, H));
        assert.notEqual(audit.result.isError, true, audit.result.content?.[0]?.text);
        const audited = audit.result.structuredContent;
        assert.equal(audited.target.mode, 'offline');
        assert.equal(audited.crawlerMatrix.length, 12);
        assert.equal(audited.robots.status, 'ok');
        assert.ok(audited.findings.some((f) => f.id === 'ROBOTS-WILDCARD-BLOCK' || f.priority === 'P0'));
        assert.deepEqual(audited.billing.events, [{ eventName: EVENT.geo, count: 1, chargedCount: 1, eventPriceUsd: 0.02 }]);

        const generated = await json(await post(base, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'generate_llms_txt_and_teaser', arguments: { baseUrl: SITE, html: PAGE, robotsTxt: ROBOTS_ALLOW_ALL, brandName: 'Smoke Example', tagline: 'Deterministic smoke-test page.' } } }, H));
        assert.notEqual(generated.result.isError, true, generated.result.content?.[0]?.text);
        const draft = generated.result.structuredContent;
        assert.match(draft.llmsTxt, /^# Smoke Example\n\n> Deterministic smoke-test page\.\n/);
        assert.match(draft.llmsTxt, /\n## Docs\n/, 'H2 link sections follow the llmstxt.org spec');
        assert.equal(draft.scores.geoGrade, 'F');
        assert.deepEqual(draft.billing.events, [{ eventName: EVENT.generate, count: 1, chargedCount: 1, eventPriceUsd: 0.03 }]);
        assert.equal(generated.result.content[0].text, draft.teaser);
    });

    await check('GET /health now reports 3 dry-run billing events (nothing charged) and 1 session', async () => {
        const body = await json(await fetch(`${base}/health`));
        assert.equal(body.sessions, 1);
        assert.equal(body.billing.events, 3);
        assert.equal(body.billing.charged, 0);
        assert.deepEqual(
            body.billingEvents.map((e) => `${e.eventName}=${e.count}`).sort(),
            ['tool-call-geo-audit=1', 'tool-call-llmsteaser-generate=1', 'tool-call-wcag-quickcheck=1'],
        );
    });

    // e) adversarial input
    await check('SSRF guard: audit of the container\'s own loopback URL is reported as P0 PAGE-FETCH-FAILED and the server is never contacted', async () => {
        const before = await json(await fetch(`${base}/health`));
        const response = await post(base, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'audit_geo_ai_readiness', arguments: { url: `http://127.0.0.1:${CONTAINER_PORT}/health` } } }, H);
        assert.equal(response.status, 200);
        const body = await json(response);
        assert.notEqual(body.result.isError, true, body.result.content?.[0]?.text);
        const out = body.result.structuredContent;
        assert.equal(out.target.mode, 'live');
        assert.equal(out.robots.status, 'error');
        const finding = out.findings.find((f) => f.id === 'PAGE-FETCH-FAILED');
        assert.ok(finding, 'P0 PAGE-FETCH-FAILED finding');
        assert.equal(finding.priority, 'P0');
        assert.match(finding.detail, /^SSRF: loopback address 127\.0\.0\.1 is not allowed/);
        const after = await json(await fetch(`${base}/health`));
        // exactly the tools/call and this /health request reached the server: the refused audit never fetched anything
        assert.equal(after.requests - before.requests, 2, `server saw ${after.requests - before.requests} requests instead of 2`);
    });

    await check('SSRF guard: the link-local metadata address is refused by the live audit and the live WCAG check', async () => {
        const audit = await json(await post(base, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'audit_geo_ai_readiness', arguments: { url: METADATA_URL } } }, H));
        assert.notEqual(audit.result.isError, true);
        const finding = audit.result.structuredContent.findings.find((f) => f.id === 'PAGE-FETCH-FAILED');
        assert.equal(finding?.priority, 'P0');
        assert.match(finding?.detail ?? '', /^SSRF: link-local address 169\.254\.169\.254 is not allowed/);

        const wcag = await json(await post(base, { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'quickcheck_wcag22_html', arguments: { url: METADATA_URL } } }, H));
        assert.equal(wcag.result.isError, true);
        assert.equal(wcag.result.structuredContent, undefined);
        assert.match(wcag.result.content[0].text, /link-local address 169\.254\.169\.254 is not allowed/);
    });

    await check('malformed JSON body is rejected (HTTP 400) and the server keeps serving', async () => {
        const response = await post(base, 'not json at all {', H);
        assert.equal(response.status, 400);
        assert.equal((await fetch(`${base}/health`)).status, 200);
    });

    await check('malformed request-target (GET //) returns 400 and the server keeps serving (B1)', async () => {
        const malformed = await rawHttpRequest(port, 'GET // HTTP/1.1\r\nHost: smoke\r\nConnection: close\r\n\r\n');
        assert.match(malformed, /^HTTP\/1\.1 400 /);
        const healthAfter = await fetch(`${base}/health`);
        assert.equal(healthAfter.status, 200);
        assert.equal((await json(healthAfter)).health, 'ok');
    });

    await check('malformed JSON-RPC (unknown method, invalid request) is answered with a JSON-RPC error, not a crash', async () => {
        const unknown = await post(base, { jsonrpc: '2.0', id: 9, method: 'no/such/method', params: {} }, H);
        const unknownBody = await json(unknown);
        assert.equal(unknownBody.result, undefined);
        assert.equal(unknownBody.error.code, -32601);
        assert.equal(unknownBody.id, 9);

        const invalid = await post(base, { jsonrpc: '1.0', method: 'tools/list' }, H);
        const invalidBody = await json(invalid);
        assert.equal(invalidBody.result, undefined);
        assert.ok(invalidBody.error && typeof invalidBody.error.code === 'number');

        assert.equal((await fetch(`${base}/health`)).status, 200);
    });

    await check('POST /mcp without the Accept header (or with an unusable one) returns 406', async () => {
        const missing = await fetch(`${base}${MCP_PATH}`, { method: 'POST', headers: { 'content-type': 'application/json', ...H }, body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} }) });
        assert.equal(missing.status, 406);
        const wrong = await post(base, { jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} }, { ...H, accept: 'text/plain' });
        assert.equal(wrong.status, 406);
    });

    await check('an unknown Mcp-Session-Id returns 404 and a non-initialize call without a session returns 400', async () => {
        const unknownSession = await post(base, { jsonrpc: '2.0', id: 12, method: 'tools/list', params: {} }, { [SESSION_HEADER]: 'not-a-session' });
        assert.equal(unknownSession.status, 404);
        const noSession = await fetch(`${base}${MCP_PATH}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: ACCEPT }, body: JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'tools/list', params: {} }) });
        assert.equal(noSession.status, 400);
    });

    await check('tools/call with invalid arguments returns an isError result without being billed; 6 events total', async () => {
        const response = await post(base, { jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'audit_geo_ai_readiness', arguments: {} } }, H);
        assert.equal(response.status, 200);
        const body = await json(response);
        assert.equal(body.result.isError, true);
        assert.match(body.result.content[0].text, /Input validation error/);

        const still = await json(await fetch(`${base}/health`));
        assert.equal(still.sessions, 1);
        assert.equal(still.billing.events, 6, '3 real calls + 3 SSRF-refused live calls are charged, the schema violation is not');
        assert.equal(still.billing.charged, 0);
        assert.deepEqual(
            still.billingEvents.map((e) => `${e.eventName}=${e.count}`).sort(),
            ['tool-call-geo-audit=3', 'tool-call-llmsteaser-generate=1', 'tool-call-wcag-quickcheck=2'],
        );
    });

    await check('DELETE /mcp ends the session; the id is gone afterwards; container logs carry no host paths', async () => {
        const del = await fetch(`${base}${MCP_PATH}`, { method: 'DELETE', headers: H });
        assert.ok(del.status === 200 || del.status === 204);
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.equal((await json(await fetch(`${base}/health`))).sessions, 0);
        const after = await post(base, { jsonrpc: '2.0', id: 15, method: 'tools/list', params: {} }, H);
        assert.equal(after.status, 404);

        const logs = docker(['logs', NAME]);
        assert.equal(logs.status, 0, logs.stderr);
        const output = `${logs.stdout}\n${logs.stderr}`;
        assert.match(logs.stderr, /"message":"mcp session opened"/);
        assert.doesNotMatch(output, HOST_PATH);
    });
} catch (error) {
    failed = true;
    console.error(`[fail] ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    const logs = docker(['logs', NAME], 30_000);
    if (logs.status === 0) console.error(`--- container logs (${NAME}) ---\n${logs.stdout}${logs.stderr}`);
} finally {
    const rm = docker(['rm', '-f', NAME], 60_000);
    const left = docker(['ps', '-a', '--filter', `name=^/${NAME}$`, '--format', '{{.Names}}']);
    const removed = rm.status === 0 && left.stdout.trim() === '';
    console.log(removed ? `[ok]   container ${NAME} removed` : `[fail] container ${NAME} could not be removed: ${rm.stderr}${left.stdout}`);
    if (!removed) failed = true;
}

console.log(`\nDOCKER SMOKE: ${passed} checks passed${failed ? ', FAILED' : ', OK'}`);
process.exit(failed ? 1 : 0);
