/**
 * Pay-Per-Event (PPE) metering.
 *
 * On the Apify platform (`APIFY_IS_AT_HOME=1`) every tool call is charged through `Actor.charge()`
 * BEFORE the work is performed; a failed charge (budget exhausted, unknown event, network) aborts the
 * tool call with an error result so the caller is never served unpaid work. The `X-Actor-Request-ID`
 * of the current HTTP request is forwarded so multi-tenant Server Actors bill the calling tenant.
 *
 * Everywhere else the meter runs in dry-run mode: the same event names and counts are recorded as
 * structured JSON-Lines telemetry (in-memory summary + optional file), which is what the E2E tests assert.
 */

import { appendFile, mkdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { currentRequestId } from './request-context.js';
import { PACKAGE_NAME } from '../version.js';
import { logger } from '../log.js';

export type BillingMode = 'apify' | 'dry-run';

export const PPE_EVENTS = {
    geoAudit: 'tool-call-geo-audit',
    wcagQuickcheck: 'tool-call-wcag-quickcheck',
    llmsTeaser: 'tool-call-llmsteaser-generate',
} as const;

export type PpeEventName = (typeof PPE_EVENTS)[keyof typeof PPE_EVENTS];

/** Must stay in sync with .actor/pay_per_event.json */
export const EVENT_PRICES_USD: Readonly<Record<PpeEventName, number>> = {
    [PPE_EVENTS.geoAudit]: 0.02,
    [PPE_EVENTS.wcagQuickcheck]: 0.02,
    [PPE_EVENTS.llmsTeaser]: 0.03,
};

export function eventPriceUsd(eventName: string): number | null {
    return (EVENT_PRICES_USD as Record<string, number>)[eventName] ?? null;
}

export interface ChargeRequest {
    eventName: string;
    count: number;
    requestId?: string;
}

export interface ChargerResult {
    chargedCount: number;
    chargeId?: string | null;
}

/** Platform charger contract (implemented by the lazy `apify` adapter, mockable in tests). */
export type Charger = (request: ChargeRequest) => Promise<ChargerResult>;

export interface ChargeOutcome {
    ok: boolean;
    mode: BillingMode;
    eventName: string;
    count: number;
    chargedCount: number;
    eventPriceUsd: number | null;
    chargedUsd: number | null;
    requestId?: string;
    error?: string;
}

export interface BillingSummaryEntry {
    eventName: string;
    count: number;
    chargedCount: number;
    failures: number;
    usd: number;
}

export interface PpeMeterOptions {
    isAtHome?: boolean;
    /** Charger used when on the platform. Defaults to the lazy `apify` adapter. */
    charger?: Charger;
    /** JSON-Lines telemetry file for dry-run mode. Set `GEO_MCP_BILLING_LOG` to override. */
    logPath?: string;
    /** Disable file persistence (in-memory summary still works). */
    persist?: boolean;
}

export interface PpeMeter {
    readonly mode: BillingMode;
    readonly logPath: string;
    /** Charge `count` events of `eventName`; resolves to the outcome (never throws). */
    chargeEvent(eventName: PpeEventName | string, count?: number): Promise<ChargeOutcome>;
    summary(): BillingSummaryEntry[];
    totals(): { events: number; charged: number; failures: number; usd: number };
}

export function isAtHome(): boolean {
    return process.env.APIFY_IS_AT_HOME === '1';
}

export function defaultBillingLogPath(): string {
    if (process.env.GEO_MCP_BILLING_LOG && process.env.GEO_MCP_BILLING_LOG.trim().length > 0) {
        return path.resolve(process.env.GEO_MCP_BILLING_LOG.trim());
    }
    return path.join(tmpdir(), PACKAGE_NAME, 'billing-dryrun.jsonl');
}

interface ApifyModule {
    Actor: {
        init(options?: Record<string, unknown>): Promise<void>;
        charge(options: { eventName: string; count?: number; requestId?: string }): Promise<{ chargedCount: number }>;
        getInput<T>(): Promise<T | undefined>;
    };
}

let apifyActorPromise: Promise<ApifyModule['Actor']> | null = null;

/** Load the `apify` SDK lazily (it is only needed on the platform) and initialise the Actor once. */
export async function loadApifyActor(): Promise<ApifyModule['Actor']> {
    if (!apifyActorPromise) {
        apifyActorPromise = (async () => {
            const mod = (await import('apify')) as unknown as ApifyModule;
            await mod.Actor.init();
            return mod.Actor;
        })();
    }
    return apifyActorPromise;
}

export function apifyCharger(): Charger {
    return async (request) => {
        const Actor = await loadApifyActor();
        const result = await Actor.charge({ eventName: request.eventName, count: request.count, ...(request.requestId ? { requestId: request.requestId } : {}) });
        return { chargedCount: result.chargedCount };
    };
}

/**
 * Create `dir` together with its missing parents using plain (non-recursive) mkdir calls.
 * `mkdir(..., { recursive: true })` must be avoided: on Linux procfs it answers ENOENT for a path whose parent
 * exists and Node then retries forever, which would block every charge behind the telemetry write.
 */
async function ensureDirectory(dir: string): Promise<void> {
    const missing: string[] = [];
    for (let current = dir; ; current = path.dirname(current)) {
        const stats = await stat(current).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
            return null;
        });
        if (stats) {
            if (!stats.isDirectory()) throw new Error(`${current} exists and is not a directory`);
            break;
        }
        if (path.dirname(current) === current) throw new Error(`cannot create ${dir}`);
        missing.push(current);
    }
    for (const segment of missing.reverse()) {
        await mkdir(segment).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'EEXIST') throw error; // created concurrently — fine as long as it is a directory
        });
    }
}

export function createPpeMeter(options: PpeMeterOptions = {}): PpeMeter {
    const mode: BillingMode = options.isAtHome ?? isAtHome() ? 'apify' : 'dry-run';
    const charger: Charger = options.charger ?? apifyCharger();
    const logPath = options.logPath ?? defaultBillingLogPath();
    const persist = options.persist ?? true;
    const summary = new Map<string, BillingSummaryEntry>();
    let dirEnsured = false;

    const record = (eventName: string, charged: number, failed: boolean): void => {
        let entry = summary.get(eventName);
        if (!entry) {
            entry = { eventName, count: 0, chargedCount: 0, failures: 0, usd: 0 };
            summary.set(eventName, entry);
        }
        entry.count += 1;
        entry.chargedCount += charged;
        if (failed) entry.failures += 1;
        const price = eventPriceUsd(eventName) ?? 0;
        entry.usd = round6(entry.usd + charged * price);
    };

    const writeTelemetry = async (outcome: ChargeOutcome): Promise<void> => {
        if (!persist) return;
        try {
            if (!dirEnsured) {
                await ensureDirectory(path.dirname(logPath));
                dirEnsured = true;
            }
            await appendFile(logPath, `${JSON.stringify({ ts: new Date().toISOString(), ...outcome })}\n`, 'utf8');
        } catch (error) {
            logger.warn('billing telemetry write failed', { logPath, error: (error as Error).message });
        }
    };

    return {
        mode,
        logPath,
        async chargeEvent(eventName, count = 1) {
            const safeCount = Math.max(1, Math.floor(count));
            const requestId = currentRequestId();
            const base = { eventName, count: safeCount, requestId };
            if (mode === 'dry-run') {
                const outcome: ChargeOutcome = { ok: true, mode, ...base, chargedCount: safeCount, eventPriceUsd: eventPriceUsd(eventName), chargedUsd: null };
                record(eventName, 0, false);
                logger.info('ppe dry-run', { ...outcome });
                await writeTelemetry(outcome);
                return outcome;
            }
            try {
                const result = await charger({ eventName, count: safeCount, ...(requestId ? { requestId } : {}) });
                const ok = result.chargedCount >= safeCount;
                const outcome: ChargeOutcome = {
                    ok,
                    mode,
                    ...base,
                    chargedCount: result.chargedCount,
                    eventPriceUsd: eventPriceUsd(eventName),
                    chargedUsd: round6(result.chargedCount * (eventPriceUsd(eventName) ?? 0)),
                };
                if (!ok) outcome.error = `partial charge: requested ${safeCount}, charged ${result.chargedCount}`;
                record(eventName, result.chargedCount, !ok);
                logger.info('ppe charge', { ...outcome });
                return outcome;
            } catch (error) {
                const outcome: ChargeOutcome = { ok: false, mode, ...base, chargedCount: 0, eventPriceUsd: eventPriceUsd(eventName), chargedUsd: 0, error: (error as Error).message };
                record(eventName, 0, true);
                logger.error('ppe charge failed', { ...outcome });
                return outcome;
            }
        },
        summary() {
            return [...summary.values()].map((e) => ({ ...e }));
        },
        totals() {
            return this.summary().reduce(
                (acc, e) => ({ events: acc.events + e.count, charged: acc.charged + e.chargedCount, failures: acc.failures + e.failures, usd: round6(acc.usd + e.usd) }),
                { events: 0, charged: 0, failures: 0, usd: 0 },
            );
        },
    };
}

function round6(n: number): number {
    return Math.round(n * 1e6) / 1e6;
}
