import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { PAGE_BROKEN } from './helpers.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const IMAGE = process.env.DOCKER_SMOKE_IMAGE ?? 'apify-llms-geo-audit-mcp:smoke';
const NAME = `llms-geo-audit-smoke-${process.pid}`;
const MCP_PATH = '/mcp';
const ACCEPT = 'application/json, text/event-stream';

function docker(args: string[], timeoutMs: number) {
    return spawnSync('docker', args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, cwd: ROOT });
}

test('Docker image builds from the multi-stage Dockerfile and serves GET /, GET /health and POST /mcp (initialize + tools/call) before being removed', { timeout: 20 * 60 * 1000 }, async (t) => {
    if (process.env.SKIP_DOCKER === '1') {
        t.skip('SKIP_DOCKER=1');
        return;
    }
    const info = docker(['info', '--format', '{{.ServerVersion}}'], 30_000);
    if (info.status !== 0) {
        t.skip(`docker daemon not available: ${info.stderr?.trim()}`);
        return;
    }

    const build = docker(['build', '-t', IMAGE, '.'], 15 * 60_000);
    assert.equal(build.status, 0, `docker build failed:\n${build.stdout}\n${build.stderr}`);
    assert.match(`${build.stdout}\n${build.stderr}`, /naming to|exporting manifest/i, 'BuildKit finished and tagged the image');
    const inspect = docker(['image', 'inspect', IMAGE, '--format', '{{.Config.Labels}}'], 30_000);
    assert.equal(inspect.status, 0, inspect.stderr);
    assert.match(inspect.stdout, /llms-geo-audit-mcp/);

    const run = docker(['run', '-d', '--name', NAME, '-p', '127.0.0.1::3000', '-e', 'APIFY_IS_AT_HOME=0', IMAGE], 60_000);
    t.after(() => {
        docker(['rm', '-f', NAME], 30_000);
    });
    assert.equal(run.status, 0, `docker run failed:\n${run.stderr}`);

    try {
        const portOut = docker(['port', NAME, '3000/tcp'], 30_000);
        assert.equal(portOut.status, 0, portOut.stderr);
        const match = /127\.0\.0\.1:(\d+)/.exec(portOut.stdout);
        assert.ok(match, `unexpected docker port output: ${portOut.stdout}`);
        const base = `http://127.0.0.1:${match[1]}`;

        // readiness: poll GET /health until the container is up
        let healthy: Response | null = null;
        const deadline = Date.now() + 30_000;
        while (Date.now() < deadline && !healthy) {
            try {
                const response = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2000) });
                if (response.ok) healthy = response;
            } catch {
                /* not up yet */
            }
            if (!healthy) await new Promise((resolve) => setTimeout(resolve, 250));
        }
        assert.ok(healthy, 'container became healthy');

        const healthBody = (await healthy.json()) as any;
        assert.equal(healthBody.health, 'ok');
        assert.equal(healthBody.server, 'apify-llms-geo-audit-mcp');
        assert.equal(healthBody.billingMode, 'dry-run');
        assert.equal(healthBody.sessions, 0);

        const landing = (await (await fetch(`${base}/`, { headers: { 'x-apify-container-server-readiness-probe': '1' } })).json()) as any;
        assert.equal(landing.status, 'ok');
        assert.equal(landing.probe, 'apify-readiness');
        assert.deepEqual(landing.tools.sort(), ['audit_geo_ai_readiness', 'generate_llms_txt_and_teaser', 'quickcheck_wcag22_html']);

        const init = await fetch(`${base}${MCP_PATH}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: ACCEPT }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'docker-smoke', version: '1' } } }) });
        assert.equal(init.status, 200);
        const sessionId = init.headers.get('mcp-session-id');
        assert.ok(sessionId);
        const initBody = (await init.json()) as any;
        assert.equal(initBody.result.serverInfo.name, 'llms-geo-audit-mcp');

        const call = await fetch(`${base}${MCP_PATH}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: ACCEPT, 'mcp-session-id': sessionId as string, 'x-actor-request-id': 'docker-tenant' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'quickcheck_wcag22_html', arguments: { html: PAGE_BROKEN } } }),
        });
        assert.equal(call.status, 200);
        const callBody = (await call.json()) as any;
        assert.equal(callBody.result.structuredContent.summary.violations, 23);
        assert.equal(callBody.result.structuredContent.summary.rulesChecked, 15);
        assert.deepEqual(callBody.result.structuredContent.billing.events, [{ eventName: 'tool-call-wcag-quickcheck', count: 1, chargedCount: 1, eventPriceUsd: 0.02 }]);

        const after = (await (await fetch(`${base}/health`)).json()) as any;
        assert.equal(after.billing.events, 1);
        assert.equal(after.sessions, 1);
        assert.equal(after.billingEvents[0].chargedCount, 0, 'dry-run: nothing actually charged off-platform');

        const logs = docker(['logs', NAME], 30_000);
        assert.equal(logs.status, 0);
        assert.match(logs.stderr, /"message":"mcp session opened"/);
        assert.doesNotMatch(`${logs.stdout}\n${logs.stderr}`, /\/Users\//, 'no host paths inside the container logs');
    } finally {
        const rm = docker(['rm', '-f', NAME], 60_000);
        assert.equal(rm.status, 0, `cleanup failed: ${rm.stderr}`);
        const stillThere = docker(['ps', '-a', '--filter', `name=${NAME}`, '--format', '{{.Names}}'], 30_000);
        assert.equal(stillThere.stdout.trim(), '', 'smoke-test container is removed');
    }
});
