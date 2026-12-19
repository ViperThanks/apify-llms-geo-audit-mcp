/**
 * SSRF-guarded HTTP fetch with strict timeouts, response-size caps and manual redirect validation.
 *
 * Every hop (initial URL and each redirect target) goes through the SSRF guard; the hostname is also
 * resolved and every returned address must be public before the request is sent. Bodies are streamed
 * and the read is aborted as soon as the byte cap is exceeded.
 */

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

export interface SafeFetcherDeps {
    fetchImpl?: typeof fetch;
    lookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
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

export function createSafeFetcher(options: SafeFetchOptions = {}, deps: SafeFetcherDeps = {}): SafeFetcher {
    const settings = { ...DEFAULT_SAFE_FETCH_OPTIONS, ...options };
    const fetchImpl = deps.fetchImpl ?? fetch;
    const lookup =
        deps.lookup ??
        ((hostname: string) => dns.lookup(hostname, { all: true, verbatim: true }) as Promise<Array<{ address: string; family: number }>>);

    async function readBody(response: Response, maxBytes: number): Promise<{ text: string; bytes: number }> {
        const declared = Number(response.headers.get('content-length'));
        if (Number.isFinite(declared) && declared > maxBytes) {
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

    async function resolveHost(hostname: string): Promise<void> {
        const bare = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
        if (!settings.validateDns || /^[0-9.]+$/.test(bare) || bare.includes(':')) return; // IP literals are checked by the URL guard
        let addresses: Array<{ address: string; family: number }>;
        try {
            addresses = await lookup(bare);
        } catch (error) {
            throw new FetchError('DNS', `hostname ${hostname} could not be resolved: ${(error as Error).message}`);
        }
        const blocked = checkResolvedAddresses(addresses);
        if (blocked) throw new FetchError('SSRF', blocked.reason ?? 'hostname resolves to a private address');
        if (addresses.length === 0) throw new FetchError('DNS', `hostname ${hostname} resolved to no addresses`);
    }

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
                await resolveHost(current.hostname);
                const response = await fetchImpl(current.href, {
                    method: 'GET',
                    redirect: 'manual',
                    headers: { ...settings.headers, 'user-agent': settings.userAgent, ...(init.accept ? { accept: init.accept } : {}) },
                    signal: AbortSignal.timeout(timeoutMs),
                });
                if (response.status >= 300 && response.status < 400) {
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
                const body = await readBody(response, maxBytes);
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
