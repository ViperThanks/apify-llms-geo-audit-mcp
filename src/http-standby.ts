/**
 * Apify Standby 模式 HTTP 服务器（也可本地运行）。
 *
 *   GET  /           就绪探针（Apify 会带 `x-apify-container-server-readiness-probe`）
 *   GET  /health     JSON 健康检查 + 计费汇总
 *   POST /mcp        MCP Streamable HTTP（JSON-RPC 2.0）；GET /mcp 打开 SSE 流；DELETE /mcp 关闭会话
 *
 * 每个 MCP 会话独立持有 McpServer + StreamableHTTPServerTransport（内存态，空闲清扫 + 并发上限）。
 * 请求目标解析失败返回 400（不崩进程）；每个请求在携带 `X-Actor-Request-ID` 的请求作用域内执行，
 * 以便多租户 Server Actor 按租户计费。平台契约下绑定 0.0.0.0，否则默认只绑 127.0.0.1。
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
/** 并发 MCP 会话默认上限（超出回 503），防止无鉴权的 initialize 把 Standby 实例内存打满。 */
export const DEFAULT_MAX_SESSIONS = 256;
/** 无会话 POST 预读 body 的上限（与 SDK 默认 request body 限制同量级）。 */
const MAX_PREBODY_BYTES = 4 * 1024 * 1024;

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
    /** 并发会话上限；达到上限后新的 initialize 返回 503（默认 256）。 */
    maxSessions?: number;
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

/**
 * 解析并校验 HTTP request-target（B1）：只接受 origin-form（单个 `/` 开头）或绝对 http(s) URL；
 * 拒绝 `//`、`//?x`、畸形 IPv6 等会让 `new URL()` 抛 ERR_INVALID_URL 的目标，调用方回 400 而不是让进程退出。
 */
export function parseRequestTarget(raw: string | undefined): URL | null {
    if (typeof raw !== 'string' || raw.length === 0) return null;
    if (raw.startsWith('//')) return null;
    try {
        const parsed = new URL(raw, 'http://localhost');
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
        return parsed;
    } catch {
        return null;
    }
}

/** 读取请求体文本并限制大小；超过上限时抛错由调用方回 413/400。 */
function readRawRequestBody(req: IncomingMessage, maxBytes: number): Promise<string> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let total = 0;
        let settled = false;
        req.on('data', (chunk: Buffer) => {
            if (settled) return;
            total += chunk.length;
            if (total > maxBytes) {
                settled = true;
                reject(new Error(`request body exceeded ${maxBytes} bytes`));
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (settled) return;
            settled = true;
            resolve(Buffer.concat(chunks).toString('utf8'));
        });
        req.on('error', (error) => {
            if (settled) return;
            settled = true;
            reject(error);
        });
    });
}

/** 判断已解析的 JSON-RPC body 是否为 initialize 请求（批量请求不视为 initialize）。 */
function isInitializePayload(payload: unknown): boolean {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
    return (payload as { method?: unknown }).method === 'initialize';
}

/** 启动 Standby HTTP 服务：路由分发、会话上限（默认 256，超出 503）、空闲清扫与优雅关闭。 */
export async function startHttpStandby(options: StandbyOptions = {}): Promise<StandbyHandle> {
    const host = resolveBindHost(options.host);
    const requestedPort = options.port ?? 3000;
    const jsonResponse = options.jsonResponse ?? true;
    const sessionIdleMs = options.sessionIdleMs ?? 30 * 60 * 1000;
    const sweepIntervalMs = options.sweepIntervalMs ?? 60_000;
    const maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
    const meter = options.meter ?? createPpeMeter();
    const serverFactory: (deps: ServerDependencies) => McpServer = options.serverFactory ?? ((deps) => createDefaultMcpServer(deps));

    const sessions = new Map<string, Session>();
    const startedAt = new Date();
    let requests = 0;
    /** 正在初始化的会话占位计数，避免并发 initialize 在 await 期间一起越过上限。 */
    let pendingSessions = 0;

    /** LRU/空闲清扫：超过 sessionIdleMs 未使用的会话先移出 Map 再异步关闭，避免阻塞请求路径。 */
    const sweepIdleSessions = (): void => {
        const cutoff = Date.now() - sessionIdleMs;
        for (const [id, session] of sessions) {
            if (session.lastUsed < cutoff) {
                logger.info('closing idle mcp session', { sessionId: id, idleMs: Date.now() - session.lastUsed });
                sessions.delete(id);
                void session.server.close().catch(() => undefined);
                void session.transport.close().catch(() => undefined);
            }
        }
    };
    const sweeper = setInterval(sweepIdleSessions, sweepIntervalMs);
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
            const method = (req.method ?? 'GET').toUpperCase();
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
            // 无会话请求：只有 POST initialize 才需要实例化 McpServer/transport（其余直接按协议拒绝）。
            let parsedBody: unknown;
            if (method === 'POST') {
                let rawBody: string;
                try {
                    rawBody = await readRawRequestBody(req, MAX_PREBODY_BYTES);
                } catch (error) {
                    sendJson(res, 413, { jsonrpc: '2.0', error: { code: -32600, message: error instanceof Error ? error.message : 'request body too large' }, id: null }, corsHeaders(req));
                    return;
                }
                try {
                    parsedBody = rawBody.trim().length > 0 ? JSON.parse(rawBody) : undefined;
                } catch {
                    sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error: invalid JSON body' }, id: null }, corsHeaders(req));
                    return;
                }
                if (!isInitializePayload(parsedBody)) {
                    sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32600, message: 'Bad Request: no valid session ID provided for a non-initialize request' }, id: null }, corsHeaders(req));
                    return;
                }
            } else {
                sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32000, message: 'Bad Request: Session required' }, id: null }, corsHeaders(req));
                return;
            }
            // 先清扫已过期会话，再检查并发上限（含正在初始化的占位）；超限回 503 且不创建任何 McpServer。
            sweepIdleSessions();
            if (sessions.size + pendingSessions >= maxSessions) {
                logger.warn('mcp session limit reached', { requestId, sessions: sessions.size, maxSessions });
                sendJson(res, 503, { jsonrpc: '2.0', error: { code: -32000, message: `Server busy: maximum ${maxSessions} concurrent MCP sessions reached` }, id: null }, { ...corsHeaders(req), 'retry-after': '1' });
                return;
            }
            pendingSessions += 1;
            let assignedId: string | undefined;
            let server: McpServer | undefined;
            let transport: StreamableHTTPServerTransport | undefined;
            try {
                transport = new StreamableHTTPServerTransport({
                    sessionIdGenerator: () => randomUUID(),
                    enableJsonResponse: jsonResponse,
                    onsessioninitialized: (id) => {
                        assignedId = id;
                    },
                });
                server = serverFactory({ meter, fetchOptions: options.fetchOptions, fetcherDeps: options.fetcherDeps });
                transport.onerror = (error) => logger.warn('mcp transport error', { requestId, error: error.message });
                transport.onclose = () => {
                    if (assignedId) sessions.delete(assignedId);
                };
                await server.connect(transport);
                await transport.handleRequest(req, res, parsedBody);
            } finally {
                pendingSessions -= 1;
                if (assignedId && server && transport) {
                    sessions.set(assignedId, { id: assignedId, transport, server, lastUsed: Date.now() });
                    logger.info('mcp session opened', { sessionId: assignedId, requestId, sessions: sessions.size });
                } else {
                    if (server) await server.close().catch(() => undefined);
                    if (transport) await transport.close().catch(() => undefined);
                }
            }
        });
    };

    const httpServer = createServer((req, res) => {
        requests += 1;
        const method = (req.method ?? 'GET').toUpperCase();
        res.setHeader('x-powered-by', `${PACKAGE_NAME}/${PACKAGE_VERSION}`);
        // B1：request-target 解析放进 try/catch 并做白名单校验；`GET //` 等畸形目标返回 400，不能抛出进程。
        let url: URL;
        try {
            const parsed = parseRequestTarget(req.url);
            if (!parsed) {
                logger.warn('invalid http request target', { target: (req.url ?? '').slice(0, 80) });
                sendJson(res, 400, { error: 'bad_request', message: 'Invalid request target' }, corsHeaders(req));
                return;
            }
            url = parsed;
        } catch (error) {
            logger.warn('http request target parse failed', { error: error instanceof Error ? error.message : String(error) });
            sendJson(res, 400, { error: 'bad_request', message: 'Invalid request target' }, corsHeaders(req));
            return;
        }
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
