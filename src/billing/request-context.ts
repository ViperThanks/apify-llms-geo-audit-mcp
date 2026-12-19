/**
 * Per-request attribution context.
 *
 * Apify multi-tenant Server Actors identify the caller with the `X-Actor-Request-ID` header on every
 * HTTP request. The standby server runs each MCP request inside this context so tool handlers can pass
 * `requestId` to `Actor.charge()` and bill the right tenant.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

export const ACTOR_REQUEST_ID_HEADER = 'x-actor-request-id';

export interface RequestScope {
    requestId?: string;
    sessionId?: string;
}

const storage = new AsyncLocalStorage<RequestScope>();

export function runWithRequestScope<T>(scope: RequestScope, fn: () => Promise<T>): Promise<T> {
    return storage.run(scope, fn);
}

export function currentRequestScope(): RequestScope | undefined {
    return storage.getStore();
}

export function currentRequestId(): string | undefined {
    return storage.getStore()?.requestId;
}

export function requestIdFromHeaders(headers: Record<string, string | string[] | undefined> | { get(name: string): string | null }): string | undefined {
    let value: string | string[] | null | undefined;
    if (typeof (headers as { get?: unknown }).get === 'function') {
        value = (headers as { get(name: string): string | null }).get(ACTOR_REQUEST_ID_HEADER);
    } else {
        const record = headers as Record<string, string | string[] | undefined>;
        const key = Object.keys(record).find((k) => k.toLowerCase() === ACTOR_REQUEST_ID_HEADER);
        value = key === undefined ? undefined : record[key];
    }
    if (Array.isArray(value)) value = value[0];
    const text = typeof value === 'string' ? value.trim() : '';
    return text.length > 0 ? text : undefined;
}
