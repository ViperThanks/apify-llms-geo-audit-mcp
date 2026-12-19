#!/usr/bin/env node
/**
 * Privacy / leak audit over the repository tree (source, tests, packaging, docs).
 * Scans every file except build output, dependencies and the lock file; exits 1 on any finding.
 *
 *   node scripts/privacy-audit.mjs [root]   — root defaults to the repository directory
 *
 * Reserved / documentation addresses that the SSRF tests legitimately reference (loopback, RFC 1918,
 * link-local, CGNAT, TEST-NET) are whitelisted; every other IPv4 literal is reported.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL('..', import.meta.url));
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', '.local', 'apify_storage']);
const SKIP_FILES = new Set(['package-lock.json', 'billing-dryrun.jsonl']);

function walk(dir, out = []) {
    for (const entry of readdirSync(dir)) {
        if (SKIP_DIRS.has(entry)) continue;
        const full = join(dir, entry);
        const stat = statSync(full);
        if (stat.isDirectory()) walk(full, out);
        else if (!SKIP_FILES.has(entry) && !entry.endsWith('.tsbuildinfo') && full !== fileURLToPath(import.meta.url)) out.push(full);
    }
    return out;
}

const files = walk(ROOT).sort();
const textFiles = files.filter((f) => !/\.(png|jpg|gif|ico|woff2?|ttf|zip|gz)$/i.test(f));

/**
 * IPv4 literals that are reserved for documentation or special use (RFC 5737 TEST-NET, loopback, RFC 1918,
 * link-local, CGNAT, this-network, multicast, benchmark, reserved) and can never identify a real host.
 */
function isWhitelistedIpv4(ip) {
    const [a, b, c] = ip.split('.').map((o) => Number(o));
    if (a === undefined || b === undefined || c === undefined) return false;
    return (
        a === 0 ||
        a === 10 ||
        a === 127 ||
        (a === 100 && b >= 64 && b <= 127) ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 192 && b === 0 && (c === 0 || c === 2)) ||
        (a === 198 && (b === 18 || b === 19)) ||
        (a === 198 && b === 51 && c === 100) ||
        (a === 203 && b === 0 && c === 113) ||
        a >= 224
    );
}

const WHITELISTED_INTERNAL_HOSTS = new Set(['db.example.internal', 'client.example', 'localhost', 'printer.local', 'db.corp', 'metadata.google.internal']);

function findIpv4(line) {
    const re = /(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w.])/g;
    const hits = [];
    let match;
    while ((match = re.exec(line)) !== null) {
        if (!isWhitelistedIpv4(match[0])) hits.push(match[0]);
    }
    return hits;
}

const CHECKS = [
    { category: 'home-paths', description: 'absolute /Users or /home paths', re: /\/Users\/|\/home\/[A-Za-z0-9_]+\//g },
    { category: 'private-ips', description: 'IPv4 addresses outside the reserved / documentation ranges', fn: findIpv4 },
    { category: 'secrets', description: 'API keys / tokens / passwords (non-placeholder)', re: /apify_api_[a-z0-9]{10,}|\bsk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|password\s*[:=]\s*[^$\s{<]{4,}/gi },
    { category: 'emails', description: 'personal e-mail addresses', re: /[A-Za-z0-9._%+-]+@(?:gmail|qq|163|126|outlook|hotmail|icloud|foxmail)\.com/g },
    { category: 'internal-hosts', description: 'real internal hostnames (non-example domains)', re: new RegExp(`(?<![a-z0-9.-])(?!(?:${[...WHITELISTED_INTERNAL_HOSTS].map((h) => h.replace(/\./g, '\\.')).join('|')})\\b)[a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.(?:internal|corp|lan|local)\\b`, 'g') },
];

let hits = 0;
console.log(`Privacy audit over ${textFiles.length} files in ${relative(process.cwd(), ROOT) || '.'}`);
for (const check of CHECKS) {
    const matches = [];
    for (const file of textFiles) {
        const text = readFileSync(file, 'utf8');
        const lines = text.split('\n');
        lines.forEach((line, index) => {
            const found = check.fn ? check.fn(line).length > 0 : (() => {
                check.re.lastIndex = 0;
                return check.re.test(line);
            })();
            if (found) matches.push(`    ${relative(ROOT, file)}:${index + 1}: ${line.trim().slice(0, 140)}`);
        });
    }
    if (matches.length > 0) {
        hits += matches.length;
        console.log(`[LEAK] ${check.category} — ${check.description}`);
        console.log(matches.join('\n'));
    } else {
        console.log(`[ok]   ${check.category} — ${check.description}`);
    }
}
console.log('');
if (hits === 0) {
    console.log('PRIVACY AUDIT: 0 leaks');
} else {
    console.log(`PRIVACY AUDIT: ${hits} leak(s) found`);
    process.exit(1);
}
