import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = path.join(ROOT, 'scripts', 'privacy-audit.mjs');

function run(root?: string) {
    return spawnSync(process.execPath, [SCRIPT, ...(root ? [root] : [])], { encoding: 'utf8' });
}

test('privacy audit over the repository reports 0 leaks and exits 0', () => {
    const result = run();
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /Privacy audit over \d+ files/);
    assert.match(result.stdout, /\[ok\]\s+home-paths/);
    assert.match(result.stdout, /\[ok\]\s+private-ips/);
    assert.match(result.stdout, /\[ok\]\s+secrets/);
    assert.match(result.stdout, /\[ok\]\s+emails/);
    assert.match(result.stdout, /\[ok\]\s+internal-hosts/);
    assert.match(result.stdout, /PRIVACY AUDIT: 0 leaks/);
    assert.doesNotMatch(result.stdout, /\[LEAK\]/);
});

test('privacy audit catches planted leaks (home path, real IP, API token, personal e-mail, internal host) and exits 1', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'planted-'));
    try {
        mkdirSync(path.join(dir, 'src'));
        // Planted literals are assembled from fragments so this test file itself stays leak-free.
        writeFileSync(
            path.join(dir, 'src', 'leak.ts'),
            [
                'const home = "/Use' + 'rs/someone/secret/file.txt";',
                'const ip = "203.0.113.10"; // whitelisted documentation address — must NOT be reported',
                'const real = "198.51.99' + '.1";',
                'const token = "' + 'apify_' + 'api_abcdefghijklmnopqrst";',
                'const mail = "someone@example.invalid"; // not a personal provider — must NOT be reported',
                'const personal = "someone@' + 'gmail.com";',
                'const ok = "db.example.internal"; // whitelisted internal example',
                'const bad = "vpn.company' + '.local";',
                '',
            ].join('\n'),
        );
        writeFileSync(path.join(dir, 'README.md'), '# Fine\n\nNo leaks here. Use `127.0.0.1` and `10.0.0.1` only as SSRF test targets.\n');
        const result = run(dir);
        assert.equal(result.status, 1);
        const out = result.stdout;
        assert.match(out, /\[LEAK\] home-paths[\s\S]*src\/leak\.ts:1/);
        assert.match(out, /\[LEAK\] private-ips[\s\S]*src\/leak\.ts:3: .*198\.51\.99\.1/);
        assert.doesNotMatch(out, /private-ips[\s\S]*203\.0\.113\.10/, 'documentation address is not a leak');
        assert.doesNotMatch(out, /README\.md/, 'loopback and RFC 1918 test targets are not leaks');
        assert.match(out, /\[LEAK\] secrets[\s\S]*src\/leak\.ts:4/);
        assert.match(out, /\[LEAK\] emails[\s\S]*src\/leak\.ts:6: .*someone@/);
        assert.doesNotMatch(out, /emails[\s\S]*example\.invalid/, 'example.invalid is not a personal provider');
        assert.match(out, /\[LEAK\] internal-hosts[\s\S]*src\/leak\.ts:8: .*vpn\.company/);
        assert.doesNotMatch(out, /internal-hosts[\s\S]*db\.example\.internal/);
        assert.match(out, /PRIVACY AUDIT: 5 leak\(s\) found/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
