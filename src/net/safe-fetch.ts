/**
 * SSRF-guarded HTTP fetch with strict timeouts, response-size caps and manual redirect validation.
 *
 * 每一跳（初始 URL 与每个重定向目标）都先过 SSRF 守卫，再解析并校验全部 DNS 答案；真实请求不再依赖
 * undici 再次解析（修复 DNS TOCTOU / rebinding）：默认走 Node http/https，并把校验通过的地址通过自定义
 * lookup 固定到本次连接，遇到 TLS 时 SNI/Host 仍使用原主机名。响应体流式读取并在超过字节上限时立即中止。
 */

import http from 'node:http';
import https from 'node:https';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import type { LookupFunction } from 'node:net';
import { promises as dns } from 'node:dns';
import { checkResolvedAddresses, checkUrl } from './ssrf.js';
import { USER_AGENT } from '../version.js';

export type FetchErrorCode = 'SSRF' | 'TIMEOUT' | 'TOO_LARGE' | 'DNS' | 'NETWORK' | 'HTTP';

export class FetchError extends Error {
    readonly code: FetchErrorCode;
    readonly status: number | null;
    constructor(code: FetchErrorCode, message: string, status: number | null = null) {
        super(message);
        this.name = 'FetchError';
        this.code = code;
        this.status = status;
    }
}

export interface SafeFetchOptions {
    /** Total per-request timeout (connect + headers + body). Default 8000 ms. */
    timeoutMs?: number;
    /** Maximum response body size in bytes. Default 1 MiB. */
    maxBytes?: number;
    /** Maximum redirects to follow. Default 5. */
    maxRedirects?: number;
    /** Polite User-Agent. */
    userAgent?: string;
    /** Extra headers merged into every request. */
    headers?: Record<string, string>;
    /** Validate DNS answers against the guard (default true). Tests may inject a lookup. */
    validateDns?: boolean;
}

export const DEFAULT_SAFE_FETCH_OPTIONS: Required<SafeFetchOptions> = {
    timeoutMs: 8_000,
    maxBytes: 1_048_576,
    maxRedirects: 5,
    userAgent: USER_AGENT,
    headers: { accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5', 'accept-encoding': 'identity' },
    validateDns: true,
};

/** 测试可替换的 Node 请求实现（默认 http/https.request）；用于断言 pinned lookup 已注入。 */
export type NodeRequestImpl = (url: URL, options: http.RequestOptions, callback: (res: IncomingMessage) => void) => http.ClientRequest;

export interface SafeFetcherDeps {
    fetchImpl?: typeof fetch;
    lookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
    /** 仅测试注入：替换默认的 Node http/https.request（不改变安全逻辑）。 */
    requestImpl?: NodeRequestImpl;
}

export type SafeFetcher = (url: string, init?: { accept?: string; timeoutMs?: number; maxBytes?: number }) => Promise<FetchResult>;

export interface FetchResult {
    ok: boolean;
    /** HTTP status of the final response (null when the request never completed). */
    status: number | null;
    /** Final URL after redirects. */
    url: string;
    contentType: string | null;
    bytes: number;
    text: string;
    durationMs: number;
    redirects: number;
    /** Present when `ok` is false. */
    errorCode?: FetchErrorCode;
    error?: string;
}

/** 一个已建立的响应视图：对 fetch Response 与 Node IncomingMessage 做最小统一。 */
interface SafeResponse {
    status: number;
    ok: boolean;
    headers: { get(name: string): string | null };
    readBody(maxBytes: number): Promise<{ text: string; bytes: number }>;
    cancel(): void;
}

/** 校验通过的 DNS 答案，作为 pinned lookup 的唯一候选地址（不再查询系统 DNS）。 */
export interface ResolvedAddress {
    address: string;
    family: number;
}

/**
 * 把校验过的地址固化成 Node lookup 函数：忽略系统 DNS，只返回已通过 SSRF 检查的地址；
 * 若请求指定了 family（4/6），必须存在同族地址，否则以 ENOTFOUND 失败（防止协议族回退绕过）。
 */
export function createPinnedLookup(addresses: ResolvedAddress[]): LookupFunction {
    return (hostname, options, callback) => {
        const rawFamily = options?.family;
        const requested = typeof rawFamily === 'string' ? (rawFamily === 'IPv4' ? 4 : rawFamily === 'IPv6' ? 6 : 0) : (rawFamily ?? 0);
        const candidates = requested === 4 || requested === 6 ? addresses.filter((entry) => entry.family === requested) : addresses;
        const chosen = candidates[0];
        if (!chosen) {
            const error = Object.assign(new Error(`pinned DNS lookup for ${hostname} has no IPv${requested || '4/6'} address`), { code: 'ENOTFOUND' }) as NodeJS.ErrnoException;
            callback(error, [], undefined);
            return;
        }
        if (options?.all) {
            callback(null, candidates);
            return;
        }
        callback(null, chosen.address, chosen.family);
    };
}

/** 把 Node 响应头包装成 `Headers.get` 形态，供上层统一读取 location/content-type/content-length。 */
function nodeHeaderGetter(headers: IncomingHttpHeaders): { get(name: string): string | null } {
    return {
        get(name: string): string | null {
            const value = headers[name.toLowerCase()];
            if (Array.isArray(value)) return value.join(', ');
            return value ?? null;
        },
    };
}

/** 读取并限制 Node 响应体大小；超限时销毁连接并抛 TOO_LARGE。 */
function readNodeBody(res: IncomingMessage, maxBytes: number): Promise<{ text: string; bytes: number }> {
    return new Promise((resolve, reject) => {
        let settled = false;
        const fail = (error: unknown): void => {
            if (settled) return;
            settled = true;
            res.destroy();
            reject(error);
        };
        const declared = Number(res.headers['content-length']);
        if (Number.isFinite(declared) && declared > maxBytes) {
            fail(new FetchError('TOO_LARGE', `response declares ${declared} bytes, cap is ${maxBytes}`));
            return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
            if (settled) return;
            total += chunk.length;
            if (total > maxBytes) {
                fail(new FetchError('TOO_LARGE', `response exceeded ${maxBytes} bytes`));
                return;
            }
            chunks.push(chunk);
        });
        res.on('end', () => {
            if (settled) return;
            settled = true;
            resolve({ text: Buffer.concat(chunks).toString('utf8'), bytes: total });
        });
        res.on('aborted', () => fail(new FetchError('NETWORK', 'response aborted before completion')));
        res.on('error', (error) => fail(error));
    });
}

/** 读取并限制 fetch Response 流式响应体大小。 */
async function readWebBody(response: Response, maxBytes: number): Promise<{ text: string; bytes: number }> {
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new FetchError('TOO_LARGE', `response declares ${declared} bytes, cap is ${maxBytes}`);
    }
    if (!response.body) return { text: '', bytes: 0 };
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new FetchError('TOO_LARGE', `response exceeded ${maxBytes} bytes`);
        }
        chunks.push(value);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    return { text, bytes: total };
}

/** 创建带 SSRF 守卫的安全 fetcher；生产路径用 Node http/https + pinned lookup，测试可注入 fetchImpl/lookup/requestImpl。 */
export function createSafeFetcher(options: SafeFetchOptions = {}, deps: SafeFetcherDeps = {}): SafeFetcher {
    const settings = { ...DEFAULT_SAFE_FETCH_OPTIONS, ...options };
    const fetchImpl = deps.fetchImpl;
    const lookup =
        deps.lookup ??
        ((hostname: string) => dns.lookup(hostname, { all: true, verbatim: true }) as Promise<Array<{ address: string; family: number }>>);
    const nodeRequest: NodeRequestImpl = deps.requestImpl ?? ((url, requestOptions, callback) => (url.protocol === 'https:' ? https.request(url, requestOptions, callback) : http.request(url, requestOptions, callback)));

    /** 解析并校验主机名，返回可用于 pinned lookup 的公网地址列表；IP 字面量或关闭校验时返回 null。 */
    async function resolveHost(hostname: string): Promise<ResolvedAddress[] | null> {
        const bare = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
        if (!settings.validateDns || /^[0-9.]+$/.test(bare) || bare.includes(':')) return null; // IP literals are checked by the URL guard
        let addresses: ResolvedAddress[];
        try {
            addresses = await lookup(bare);
        } catch (error) {
            throw new FetchError('DNS', `hostname ${hostname} could not be resolved: ${(error as Error).message}`);
        }
        const blocked = checkResolvedAddresses(addresses);
        if (blocked) throw new FetchError('SSRF', blocked.reason ?? 'hostname resolves to a private address');
        if (addresses.length === 0) throw new FetchError('DNS', `hostname ${hostname} resolved to no addresses`);
        return addresses;
    }

    /** 发起单跳请求：测试注入 fetchImpl 时走 fetch，否则走带 pinned lookup 的 Node http/https。 */
    async function performRequest(url: URL, pinned: ResolvedAddress[] | null, headers: Record<string, string>, timeoutMs: number): Promise<SafeResponse> {
        if (fetchImpl) {
            const raw = await fetchImpl(url.href, {
                method: 'GET',
                redirect: 'manual',
                headers,
                signal: AbortSignal.timeout(timeoutMs),
            });
            return {
                status: raw.status,
                ok: raw.ok,
                headers: raw.headers,
                readBody: (cap) => readWebBody(raw, cap),
                cancel: () => {
                    void raw.body?.cancel().catch(() => undefined);
                },
            };
        }
        const requestOptions: http.RequestOptions = {
            method: 'GET',
            headers,
            agent: false,
            signal: AbortSignal.timeout(timeoutMs),
        };
        if (pinned && pinned.length > 0) requestOptions.lookup = createPinnedLookup(pinned);
        const res = await new Promise<IncomingMessage>((resolve, reject) => {
            let settled = false;
            const req = nodeRequest(url, requestOptions, (response) => {
                if (settled) return;
                settled = true;
                resolve(response);
            });
            req.on('error', (error) => {
                if (settled) return;
                settled = true;
                reject(error);
            });
            req.end();
        });
        const status = res.statusCode ?? 0;
        return {
            status,
            ok: status >= 200 && status < 300,
            headers: nodeHeaderGetter(res.headers),
            readBody: (cap) => readNodeBody(res, cap),
            cancel: () => {
                res.destroy();
            },
        };
    }

    /** 执行一次受控抓取：逐跳校验 URL/DNS、手动跟随重定向、丢弃 3xx body、流式限量读取。 */
    return async function safeFetch(rawUrl: string, init: { accept?: string; timeoutMs?: number; maxBytes?: number } = {}): Promise<FetchResult> {
        const started = Date.now();
        const timeoutMs = init.timeoutMs ?? settings.timeoutMs;
        const maxBytes = init.maxBytes ?? settings.maxBytes;
        let redirects = 0;
        let current: URL = new URL('about:blank');
        try {
            const verdict = checkUrl(rawUrl);
            if (!verdict.ok || !verdict.url) throw new FetchError('SSRF', verdict.reason ?? 'URL not allowed');
            current = verdict.url;
            let lastError: FetchError | null = null;
            for (;;) {
                const pinned = await resolveHost(current.hostname);
                const response = await performRequest(current, pinned, { ...settings.headers, 'user-agent': settings.userAgent, ...(init.accept ? { accept: init.accept } : {}) }, timeoutMs);
                if (response.status >= 300 && response.status < 400) {
                    // 3xx 响应体直接丢弃（cancel/destroy），避免 keep-alive 连接被未读 body 占用。
                    response.cancel();
                    const location = response.headers.get('location');
                    if (!location) {
                        lastError = new FetchError('HTTP', `redirect ${response.status} without Location`, response.status);
                        break;
                    }
                    if (redirects >= settings.maxRedirects) {
                        lastError = new FetchError('HTTP', `more than ${settings.maxRedirects} redirects`, response.status);
                        break;
                    }
                    let next: URL;
                    try {
                        next = new URL(location, current);
                    } catch {
                        lastError = new FetchError('HTTP', `invalid redirect target "${location}"`, response.status);
                        break;
                    }
                    const hop = checkUrl(next.href);
                    if (!hop.ok) {
                        lastError = new FetchError('SSRF', `redirect to ${next.href} blocked: ${hop.reason ?? 'not allowed'}`, response.status);
                        break;
                    }
                    current = next;
                    redirects += 1;
                    continue;
                }
                const body = await response.readBody(maxBytes);
                return {
                    ok: response.ok,
                    status: response.status,
                    url: current.href,
                    contentType: response.headers.get('content-type'),
                    bytes: body.bytes,
                    text: body.text,
                    durationMs: Date.now() - started,
                    redirects,
                };
            }
            return {
                ok: false,
                status: lastError?.status ?? null,
                url: current.href,
                contentType: null,
                bytes: 0,
                text: '',
                durationMs: Date.now() - started,
                redirects,
                errorCode: lastError?.code ?? 'NETWORK',
                error: lastError?.message ?? 'request failed',
            };
        } catch (error) {
            const code = toErrorCode(error);
            return {
                ok: false,
                status: null,
                url: safeHref(current),
                contentType: null,
                bytes: 0,
                text: '',
                durationMs: Date.now() - started,
                redirects,
                errorCode: code,
                error: error instanceof Error ? error.message : String(error),
            };
        }
    };
}

export const safeFetch: SafeFetcher = createSafeFetcher();

function toErrorCode(error: unknown): FetchErrorCode {
    if (error instanceof FetchError) return error.code;
    const name = (error as Error)?.name ?? '';
    const message = (error as Error)?.message ?? '';
    if (name === 'TimeoutError' || name === 'AbortError' || /timed out|timeout/i.test(message)) return 'TIMEOUT';
    if (name === 'TypeError' && /fetch|network|dns|enotfound|getaddrinfo/i.test(message)) return 'NETWORK';
    return 'NETWORK';
}

function safeHref(url: URL | undefined): string {
    return url?.href ?? '';
}
