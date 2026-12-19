/**
 * Apify Standby Mode HTTP server (also usable locally).
 *
 *   GET  /            readiness probe — Apify sends this with `x-apify-container-server-readiness-probe`
 *   GET  /health      JSON health + billing summary
 *   POST /mcp         MCP Streamable HTTP (JSON-RPC 2.0); GET /mcp opens the SSE stream; DELETE /mcp ends a session
 *
 * Each MCP session gets its own McpServer + StreamableHTTPServerTransport (in-memory, swept when idle).
 * Every HTTP request runs inside a request scope carrying `X-Actor-Request-ID` so pay-per-event charges
 * are attributed to the calling tenant on multi-tenant Server Actors. Binds 0.0.0.0 when
 * ACTOR_WEB_SERVER_PORT is set (platform contract) or APIFY_IS_AT_HOME=1, 127.0.0.1 otherwise.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createDefaultMcpServer, TOOL_NAMES, type ServerDependencies } from './server.js';
import { createPpeMeter, isAtHome, loadApifyActor, type PpeMeter } from './billing/ppe.js';
import { ACTOR_REQUEST_ID_HEADER, requestIdFromHeaders, runWithRequestScope } from './billing/request-context.js';
import { logger } from './log.js';
import { isMain } from './util/main.js';
import { PACKAGE_NAME, PACKAGE_VERSION } from './version.js';

export const MCP_PATH = '/mcp';
export const READINESS_HEADER = 'x-apify-container-server-readiness-probe';
export const SESSION_HEADER = 'mcp-session-id';

export interface StandbyInput {
    mcpJsonResponse?: boolean;
}

export interface StandbyOptions {
    port?: number;
    host?: string;
    /** Respond to POST /mcp with application/json instead of an SSE stream. Default true (most client-compatible). */
    jsonResponse?: boolean;
    meter?: PpeMeter;
    serverFactory?: (deps: ServerDependencies) => McpServer;
    /** Passed through to the SSRF-guarded fetcher used by the tools (tests inject fetch/lookup). */
    fetchOptions?: ServerDependencies['fetchOptions'];
    fetcherDeps?: ServerDependencies['fetcherDeps'];
    /** Close MCP sessions idle longer than this. Default 30 minutes. */
    sessionIdleMs?: number;
    /** How often the idle sweeper runs. Default 60 seconds. */
    sweepIntervalMs?: number;
}

export interface StandbyStats {
    startedAt: string;
    uptimeSec: number;
    requests: number;
    sessions: number;
    billing: ReturnType<PpeMeter['totals']>;
    billingMode: string;
    billingEvents: ReturnType<PpeMeter['summary']>;
}

export interface StandbyHandle {
    server: Server;
    host: string;
    port: number;
    url: (path?: string) => string;
    stats: () => StandbyStats;
    close: () => Promise<void>;
}

interface Session {
    id: string;
    transport: StreamableHTTPServerTransport;
    server: McpServer;
    lastUsed: number;
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
    const payload = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload), 'cache-control': 'no-store', ...extraHeaders });
    res.end(payload);
}

export function isReadinessProbe(req: IncomingMessage): boolean {
    return Object.keys(req.headers).some((name) => name.toLowerCase() === READINESS_HEADER);
}

function corsHeaders(req: IncomingMessage): Record<string, string> {
    const origin = req.headers.origin;
    const headers: Record<string, string> = {
        'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
        'access-control-allow-headers': `content-type, accept, ${SESSION_HEADER}, ${ACTOR_REQUEST_ID_HEADER}, mcp-protocol-version, last-event-id`,
        'access-control-expose-headers': `${SESSION_HEADER}, mcp-protocol-version`,
    };
    if (typeof origin === 'string') headers['access-control-allow-origin'] = origin;
    return headers;
}

/**
 * Bind address: explicit option > GEO_MCP_HOST > 0.0.0.0 when running as an Actor (platform flag or
 * ACTOR_WEB_SERVER_PORT contract) > 127.0.0.1 for local development.
 */
export function resolveBindHost(explicit?: string): string {
    if (explicit) return explicit;
    const fromEnv = process.env.GEO_MCP_HOST;
    if (fromEnv && fromEnv.trim().length > 0) return fromEnv.trim();
    if (isAtHome() || (process.env.ACTOR_WEB_SERVER_PORT ?? '').trim().length > 0) return '0.0.0.0';
    return '127.0.0.1';
}

export async function startHttpStandby(options: StandbyOptions = {}): Promise<StandbyHandle> {
    const host = resolveBindHost(options.host);
    const requestedPort = options.port ?? 3000;
    const jsonResponse = options.jsonResponse ?? true;
    const sessionIdleMs = options.sessionIdleMs ?? 30 * 60 * 1000;
    const sweepIntervalMs = options.sweepIntervalMs ?? 60_000;
    const meter = options.meter ?? createPpeMeter();
    const serverFactory: (deps: ServerDependencies) => McpServer = options.serverFactory ?? ((deps) => createDefaultMcpServer(deps));

    const sessions = new Map<string, Session>();
    const startedAt = new Date();
    let requests = 0;

    const sweeper = setInterval(() => {
        const cutoff = Date.now() - sessionIdleMs;
        for (const [id, session] of sessions) {
            if (session.lastUsed < cutoff) {
                logger.info('closing idle mcp session', { sessionId: id, idleMs: Date.now() - session.lastUsed });
                sessions.delete(id);
                void session.server.close().catch(() => undefined);
                void session.transport.close().catch(() => undefined);
            }
        }
    }, sweepIntervalMs);
    sweeper.unref();

    const landing = () => ({
        status: 'ok',
        server: PACKAGE_NAME,
        version: PACKAGE_VERSION,
        transport: 'streamable-http',
        mcpPath: MCP_PATH,
        healthPath: '/health',
        tools: Object.values(TOOL_NAMES),
        billingMode: meter.mode,
        uptimeSec: Math.round(process.uptime()),
    });

    const handleMcp = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        const requestId = requestIdFromHeaders(req.headers);
        await runWithRequestScope({ requestId }, async () => {
            const headerValue = req.headers[SESSION_HEADER];
            const sessionId = Array.isArray(headerValue) ? headerValue[0] : headerValue;
            if (typeof sessionId === 'string' && sessionId.length > 0) {
                const session = sessions.get(sessionId);
                if (!session) {
                    sendJson(res, 404, { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found. Send an initialize request without Mcp-Session-Id to start a new session.' }, id: null }, corsHeaders(req));
                    return;
                }
                session.lastUsed = Date.now();
                await session.transport.handleRequest(req, res);
                return;
            }
            let assignedId: string | undefined;
            const transport = new StreamableHTTPServerTransport({
                sessionIdGenerator: () => randomUUID(),
                enableJsonResponse: jsonResponse,
                onsessioninitialized: (id) => {
                    assignedId = id;
                },
            });
            const server = serverFactory({ meter, fetchOptions: options.fetchOptions, fetcherDeps: options.fetcherDeps });
            transport.onerror = (error) => logger.warn('mcp transport error', { requestId, error: error.message });
            transport.onclose = () => {
                if (assignedId) sessions.delete(assignedId);
            };
            await server.connect(transport);
            try {
                await transport.handleRequest(req, res);
            } finally {
                if (assignedId) {
                    sessions.set(assignedId, { id: assignedId, transport, server, lastUsed: Date.now() });
                    logger.info('mcp session opened', { sessionId: assignedId, requestId, sessions: sessions.size });
                } else {
                    await server.close().catch(() => undefined);
                    await transport.close().catch(() => undefined);
                }
            }
        });
    };

    const httpServer = createServer((req, res) => {
        requests += 1;
        const url = new URL(req.url ?? '/', 'http://localhost');
        const method = (req.method ?? 'GET').toUpperCase();
        res.setHeader('x-powered-by', `${PACKAGE_NAME}/${PACKAGE_VERSION}`);
        if (method === 'OPTIONS') {
            res.writeHead(204, corsHeaders(req));
            res.end();
            return;
        }
        const path = url.pathname.replace(/\/+$/, '') || '/';
        try {
            if (path === '/' && (method === 'GET' || method === 'HEAD')) {
                const probe = isReadinessProbe(req);
                sendJson(res, 200, { ...landing(), probe: probe ? 'apify-readiness' : null }, corsHeaders(req));
                return;
            }
            if (path === '/health' && (method === 'GET' || method === 'HEAD')) {
                sendJson(res, 200, { ...landing(), health: 'ok', sessions: sessions.size, requests, billing: meter.totals(), billingEvents: meter.summary() }, corsHeaders(req));
                return;
            }
            if (path === MCP_PATH && (method === 'POST' || method === 'GET' || method === 'DELETE')) {
                void handleMcp(req, res).catch((error) => {
                    logger.error('mcp request handling failed', { error: error instanceof Error ? error.message : String(error) });
                    if (!res.headersSent) sendJson(res, 500, { jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null }, corsHeaders(req));
                });
                return;
            }
            sendJson(res, 404, { error: 'not_found', path, hint: `MCP endpoint is ${MCP_PATH}; health is /health` }, corsHeaders(req));
        } catch (error) {
            logger.error('http handler error', { error: error instanceof Error ? error.message : String(error) });
            if (!res.headersSent) sendJson(res, 500, { error: 'internal_error' });
        }
    });

    httpServer.keepAliveTimeout = 65_000;
    httpServer.headersTimeout = 70_000;
    httpServer.requestTimeout = 0; // long-lived SSE streams are legitimate

    await new Promise<void>((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(requestedPort, host, () => {
            httpServer.off('error', reject);
            resolve();
        });
    });
    const address = httpServer.address();
    const port = typeof address === 'object' && address ? address.port : requestedPort;

    const close = async (): Promise<void> => {
        clearInterval(sweeper);
        for (const session of sessions.values()) {
            await session.server.close().catch(() => undefined);
            await session.transport.close().catch(() => undefined);
        }
        sessions.clear();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
        httpServer.closeAllConnections?.();
    };

    return {
        server: httpServer,
        host,
        port,
        url: (path = MCP_PATH) => `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}${path}`,
        stats: () => ({
            startedAt: startedAt.toISOString(),
            uptimeSec: Math.round((Date.now() - startedAt.getTime()) / 1000),
            requests,
            sessions: sessions.size,
            billing: meter.totals(),
            billingMode: meter.mode,
            billingEvents: meter.summary(),
        }),
        close,
    };
}

async function main(): Promise<void> {
    const port = Number.parseInt(process.env.ACTOR_WEB_SERVER_PORT ?? process.env.PORT ?? '3000', 10);
    const safePort = Number.isFinite(port) && port > 0 ? port : 3000;
    let input: StandbyInput = {};
    if (isAtHome()) {
        try {
            const Actor = await loadApifyActor();
            input = (await Actor.getInput<StandbyInput>()) ?? {};
            logger.info('actor input loaded', { input });
        } catch (error) {
            logger.warn('failed to load Actor input; using defaults', { error: error instanceof Error ? error.message : String(error) });
        }
    }
    const handle = await startHttpStandby({ port: safePort, jsonResponse: input.mcpJsonResponse ?? process.env.MCP_JSON_RESPONSE !== '0' });
    logger.info(`${PACKAGE_NAME} ${PACKAGE_VERSION} listening`, { host: handle.host, port: handle.port, mcp: handle.url(), health: handle.url('/health') });
    let shuttingDown = false;
    const shutdown = async (signal: string) => {
        if (shuttingDown) return;
        shuttingDown = true;
        logger.info('shutting down', { signal, stats: handle.stats() });
        await handle.close();
        process.exit(0);
    };
    process.on('SIGTERM', () => void shutdown('SIGTERM'));
    process.on('SIGINT', () => void shutdown('SIGINT'));
}

if (isMain(import.meta.url)) {
    main().catch((error) => {
        logger.error('fatal', { error: error instanceof Error ? error.stack ?? error.message : String(error) });
        process.exit(1);
    });
}
