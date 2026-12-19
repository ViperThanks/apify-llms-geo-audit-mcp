/**
 * SSRF guard for every outbound URL.
 *
 * Blocks non-http(s) schemes, credentials in URLs, loopback (127.0.0.0/8, ::1), RFC 1918 private ranges
 * (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16), link-local (169.254.0.0/16, fe80::/10), CGNAT
 * (100.64.0.0/10), this-network (0.0.0.0/8), multicast/reserved/benchmark ranges, IPv6 ULA and the
 * IPv4-embedded IPv6 forms (::ffff:a.b.c.d, 64:ff9b::/96, 2002::/16), plus internal-only hostnames
 * (localhost, *.localhost, *.local, *.internal, *.home, *.lan, *.corp, *.arpa) and single-label hosts.
 */

import { isIP } from 'node:net';

export type IpScope =
    | 'public'
    | 'loopback'
    | 'private'
    | 'link-local'
    | 'cgnat'
    | 'unspecified'
    | 'this-network'
    | 'multicast'
    | 'reserved'
    | 'benchmark';

export interface IpVerdict {
    scope: IpScope;
    allowed: boolean;
    /** Dotted IPv4 address that was found embedded in an IPv6 form, if any. */
    embeddedIpv4?: string;
}

export class SsrfError extends Error {
    readonly code = 'SSRF';
    constructor(message: string) {
        super(message);
        this.name = 'SsrfError';
    }
}

const BLOCKED_HOSTNAMES = new Set(['localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback', 'broadcasthost']);
const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.home', '.lan', '.corp', '.intranet', '.arpa', '.test.local'];

interface V4Range {
    base: number;
    bits: number;
    scope: Exclude<IpScope, 'public'>;
}

const V4_RANGES: V4Range[] = [
    { base: 0x00000000, bits: 8, scope: 'this-network' },
    { base: 0x0a000000, bits: 8, scope: 'private' },
    { base: 0x64400000, bits: 10, scope: 'cgnat' },
    { base: 0x7f000000, bits: 8, scope: 'loopback' },
    { base: 0xa9fe0000, bits: 16, scope: 'link-local' },
    { base: 0xac100000, bits: 12, scope: 'private' },
    { base: 0xc0a80000, bits: 16, scope: 'private' },
    { base: 0xc6120000, bits: 15, scope: 'benchmark' },
    { base: 0xe0000000, bits: 4, scope: 'multicast' },
    { base: 0xf0000000, bits: 4, scope: 'reserved' },
];

interface V6Range {
    base: bigint;
    bits: number;
    scope: Exclude<IpScope, 'public'>;
}

const V6_RANGES: V6Range[] = [
    { base: 0n, bits: 128, scope: 'unspecified' },
    { base: 1n, bits: 128, scope: 'loopback' },
    { base: 0xfc00n << 112n, bits: 7, scope: 'private' },
    { base: 0xfe80n << 112n, bits: 10, scope: 'link-local' },
    { base: 0xff00n << 112n, bits: 8, scope: 'multicast' },
];

export function parseIpv4(ip: string): number | null {
    if (isIP(ip) !== 4) return null;
    return ip.split('.').reduce((acc, octet) => ((acc << 8) | parseInt(octet, 10)) >>> 0, 0) >>> 0;
}

export function ipv4FromNumber(value: number): string {
    return [value >>> 24, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff].join('.');
}

export function parseIpv6(ip: string): bigint | null {
    let text = ip.toLowerCase();
    if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
    const zone = text.indexOf('%');
    if (zone >= 0) text = text.slice(0, zone);
    if (!text.includes(':')) return null;

    // Rewrite a trailing dotted IPv4 (e.g. ::ffff:192.168.1.1) as two hex groups before expanding.
    const lastColon = text.lastIndexOf(':');
    if (lastColon >= 0 && text.slice(lastColon + 1).includes('.')) {
        const embedded = parseIpv4(text.slice(lastColon + 1));
        if (embedded === null) return null;
        text = `${text.slice(0, lastColon + 1)}${((embedded >>> 16) & 0xffff).toString(16)}:${(embedded & 0xffff).toString(16)}`;
    }

    const halves = text.split('::');
    if (halves.length > 2) return null;
    const parseGroups = (part: string): number[] | null => {
        if (!part) return [];
        return part.split(':').map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : Number.NaN));
    };
    const left = parseGroups(halves[0]);
    const right = halves.length === 2 ? parseGroups(halves[1]) : [];
    if (!left || !right) return null;
    const groups = halves.length === 2 ? [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right] : [...left, ...right];
    if (groups.length !== 8 || groups.some((g) => Number.isNaN(g) || g < 0 || g > 0xffff)) return null;
    return groups.reduce((acc, g) => (acc << 16n) | BigInt(g), 0n);
}

function inV4(value: number, base: number, bits: number): boolean {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return ((value & mask) >>> 0) === ((base & mask) >>> 0);
}

function inV6(value: bigint, base: bigint, bits: number): boolean {
    if (bits === 0) return true;
    const shift = BigInt(128 - bits);
    return value >> shift === base >> shift;
}

export function classifyIpv4Number(value: number): IpVerdict {
    for (const range of V4_RANGES) {
        if (inV4(value, range.base, range.bits)) return { scope: range.scope, allowed: false };
    }
    return { scope: 'public', allowed: true };
}

export function classifyIp(input: string): IpVerdict {
    let text = input.trim().toLowerCase();
    if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
    const zone = text.indexOf('%');
    if (zone >= 0) text = text.slice(0, zone);
    const family = isIP(text);
    if (family === 4) {
        const value = parseIpv4(text);
        return value === null ? { scope: 'reserved', allowed: false } : classifyIpv4Number(value);
    }
    if (family !== 6) return { scope: 'reserved', allowed: false };
    const value = parseIpv6(text);
    if (value === null) return { scope: 'reserved', allowed: false };
    for (const range of V6_RANGES) {
        if (inV6(value, range.base, range.bits)) return { scope: range.scope, allowed: false };
    }
    const embeddedLow = Number(value & 0xffffffffn) >>> 0;
    if (inV6(value, 0xffffn << 32n, 96) || inV6(value, 0x64ff9bn << 96n, 96) || inV6(value, 0n, 96)) {
        const verdict = classifyIpv4Number(embeddedLow);
        if (!verdict.allowed) return { ...verdict, embeddedIpv4: ipv4FromNumber(embeddedLow) };
    }
    if (inV6(value, 0x2002n << 112n, 16)) {
        const embedded = Number((value >> 80n) & 0xffffffffn) >>> 0;
        const verdict = classifyIpv4Number(embedded);
        if (!verdict.allowed) return { ...verdict, embeddedIpv4: ipv4FromNumber(embedded) };
    }
    return { scope: 'public', allowed: true };
}

export function normalizeHostname(hostname: string): string {
    return hostname.trim().toLowerCase().replace(/\.+$/, '');
}

export function isIpLiteral(hostname: string): boolean {
    const bare = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
    return isIP(bare) !== 0;
}

export interface HostnameVerdict {
    scope: IpScope | 'hostname' | 'internal-name';
    allowed: boolean;
    reason?: string;
}

export function classifyHostname(hostname: string): HostnameVerdict {
    const host = normalizeHostname(hostname);
    if (!host) return { scope: 'reserved', allowed: false, reason: 'empty hostname' };
    if (isIpLiteral(host)) {
        const verdict = classifyIp(host);
        if (verdict.allowed) return { scope: verdict.scope, allowed: true };
        return { scope: verdict.scope, allowed: false, reason: `${verdict.scope} address ${verdict.embeddedIpv4 ?? host} is not allowed` };
    }
    if (BLOCKED_HOSTNAMES.has(host)) return { scope: 'internal-name', allowed: false, reason: `"${host}" is an internal hostname` };
    if (BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))) return { scope: 'internal-name', allowed: false, reason: `"${host}" is an internal-only hostname` };
    if (!host.includes('.')) return { scope: 'internal-name', allowed: false, reason: `"${host}" is a single-label hostname` };
    return { scope: 'hostname', allowed: true };
}

export interface UrlVerdict {
    ok: boolean;
    url: URL | null;
    reason?: string;
}

/** Pure URL-syntax check (no DNS). Safe to call on untrusted input. */
export function checkUrl(raw: string): UrlVerdict {
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        return { ok: false, url: null, reason: 'not a valid absolute URL' };
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return { ok: false, url: null, reason: `scheme "${url.protocol.replace(':', '')}" is not allowed (only http/https)` };
    }
    if (url.username || url.password) return { ok: false, url: null, reason: 'credentials embedded in the URL are not allowed' };
    const host = classifyHostname(url.hostname);
    if (!host.allowed) return { ok: false, url: null, reason: host.reason ?? `host "${url.hostname}" is not allowed` };
    return { ok: true, url };
}

export function assertPublicUrl(raw: string): URL {
    const verdict = checkUrl(raw);
    if (!verdict.ok || !verdict.url) throw new SsrfError(`URL blocked by SSRF guard: ${verdict.reason ?? 'not allowed'} (${truncate(raw)})`);
    return verdict.url;
}

export function isPublicUrl(raw: string): boolean {
    return checkUrl(raw).ok;
}

/** Validate resolved DNS answers: every address must be public (defeats DNS names that resolve to private space). */
export function checkResolvedAddresses(addresses: Array<{ address: string }>): UrlVerdict | null {
    for (const { address } of addresses) {
        const verdict = classifyIp(address);
        if (!verdict.allowed) {
            return { ok: false, url: null, reason: `hostname resolves to ${verdict.scope} address ${verdict.embeddedIpv4 ?? address}` };
        }
    }
    return null;
}

function truncate(value: string, max = 120): string {
    return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}
