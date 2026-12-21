import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http, { createServer, type IncomingMessage } from 'node:http';
import { checkUrl, classifyIp, classifyHostname, parseIpv6, SsrfError, assertPublicUrl, isPublicUrl } from '../dist/net/ssrf.js';
import { Readable } from 'node:stream';
import { createPinnedLookup, createSafeFetcher, DEFAULT_SAFE_FETCH_OPTIONS, type SafeFetcherDeps } from '../dist/net/safe-fetch.js';

const PUBLIC_DOC_ADDRESS = [{ address: '203.0.113.10', family: 4 }];

function fakeDeps(fetchImpl: typeof fetch, lookup?: SafeFetcherDeps['lookup']): SafeFetcherDeps {
    return { fetchImpl, lookup: lookup ?? (async () => PUBLIC_DOC_ADDRESS) };
}

const okHtml = () => new Response('<!doctype html><html><body><p>hi</p></body></html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });

test('SSRF guard blocks loopback, private, link-local, CGNAT, multicast, internal hostnames and non-http schemes', () => {
    const blocked = [
        'http://127.0.0.1/',
        'http://127.0.0.1:8080/admin',
        'http://127.8.8.8/',
        'http://localhost/',
        'http://LOCALHOST:3000/',
        'http://api.localhost/',
        'http://169.254.169.254/latest/meta-data/',
        'http://10.0.0.1/',
        'http://10.255.255.255/',
        'http://192.168.1.1/',
        'http://172.16.0.1/',
        'http://172.31.255.254/',
        'http://100.64.0.1/',
        'http://0.0.0.0/',
        'http://224.0.0.1/',
        'http://[::1]/',
        'http://[::]/',
        'http://[::ffff:127.0.0.1]/',
        'http://[::ffff:192.168.1.1]/',
        'http://[fd00::1]/',
        'http://[fe80::1]/',
        'http://[64:ff9b::10.0.0.1]/',
        'http://[2002:7f00:1::]/',
        'http://2130706433/',
        'http://0x7f.0.0.1/',
        'http://metadata.google.internal/computeMetadata/v1/',
        'http://printer.local/',
        'http://intranet/',
        'http://db.corp/',
        'file:///etc/passwd',
        'ftp://example.com/',
        'gopher://example.com/',
        'javascript:alert(1)',
        'data:text/html,hi',
        'http://user:pass@example.com/',
        'not a url',
        '',
    ];
    for (const url of blocked) {
        const verdict = checkUrl(url);
        assert.equal(verdict.ok, false, `expected blocked: ${url}`);
        assert.ok(verdict.reason, `reason for ${url}`);
    }
    assert.throws(() => assertPublicUrl('http://127.0.0.1:3000/'), SsrfError);
    assert.equal(isPublicUrl('http://127.0.0.1:3000/'), false);
});

test('SSRF guard allows public http(s) URLs and documentation addresses', () => {
    const allowed = ['https://example.com', 'http://example.com/path?x=1#y', 'https://sub.example.co.uk:8443/x', 'http://203.0.113.10/', 'http://192.0.2.1:8080/', 'https://example.com/a%20b'];
    for (const url of allowed) {
        const verdict = checkUrl(url);
        assert.equal(verdict.ok, true, `expected allowed: ${url} (${verdict.reason})`);
        assert.ok(verdict.url instanceof URL);
    }
    assert.equal(assertPublicUrl('https://example.com/x').href, 'https://example.com/x');
});

test('classifyIp handles IPv6 embedded-IPv4 forms and prefix ranges', () => {
    assert.deepEqual(classifyIp('203.0.113.10'), { scope: 'public', allowed: true });
    assert.deepEqual(classifyIp('169.254.169.254'), { scope: 'link-local', allowed: false });
    assert.deepEqual(classifyIp('::1'), { scope: 'loopback', allowed: false });
    assert.deepEqual(classifyIp('fe80::1'), { scope: 'link-local', allowed: false });
    assert.deepEqual(classifyIp('fd12::1'), { scope: 'private', allowed: false });
    assert.deepEqual(classifyIp('::ffff:10.0.0.1'), { scope: 'private', allowed: false, embeddedIpv4: '10.0.0.1' });
    assert.deepEqual(classifyIp('::ffff:203.0.113.10'), { scope: 'public', allowed: true });
    assert.deepEqual(classifyIp('2002:c0a8:0101::'), { scope: 'private', allowed: false, embeddedIpv4: '192.168.1.1' });
    assert.deepEqual(classifyIp('2001:db8::1'), { scope: 'public', allowed: true });
    assert.equal(parseIpv6('::1'), 1n);
    assert.equal(parseIpv6('2001:db8::'), 0x20010db8n << 96n);
    assert.equal(parseIpv6('::ffff:203.0.113.5'), 0xffffcb007105n);
    assert.equal(parseIpv6('::ffff:203.0.113'), null);
    assert.equal(parseIpv6('1:2:3:4:5:6:7'), null);
    assert.equal(classifyHostname('example.com').allowed, true);
    assert.equal(classifyHostname('a.localhost').allowed, false);
    assert.equal(classifyHostname('intranet').allowed, false);
});

test('safeFetch refuses a real loopback HTTP server without contacting it', async (t) => {
    let hits = 0;
    const server = createServer((_req, res) => {
        hits += 1;
        res.end('secret');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as { port: number }).port;
    const fetcher = createSafeFetcher();
    for (const url of [`http://127.0.0.1:${port}/`, `http://localhost:${port}/`, `http://[::1]:${port}/`]) {
        const result = await fetcher(url);
        assert.equal(result.ok, false, url);
        assert.equal(result.errorCode, 'SSRF', url);
        assert.match(result.error ?? '', /not allowed|loopback|internal/i);
    }
    assert.equal(hits, 0, 'the guarded server was never reached');
});

test('safeFetch fetches a public page through an injected client, resolves DNS and reports bytes', async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetcher = createSafeFetcher({}, fakeDeps(async (url, init) => {
        seen.push({ url: String(url), headers: init?.headers as Record<string, string> });
        return okHtml();
    }));
    const result = await fetcher('https://example.com/page');
    assert.equal(result.ok, true);
    assert.equal(result.status, 200);
    assert.equal(result.url, 'https://example.com/page');
    assert.equal(result.text, '<!doctype html><html><body><p>hi</p></body></html>');
    assert.equal(result.bytes, Buffer.byteLength(result.text, 'utf8'));
    assert.equal(result.contentType, 'text/html; charset=utf-8');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].headers['user-agent'], DEFAULT_SAFE_FETCH_OPTIONS.userAgent);
    assert.match(seen[0].headers['accept'], /text\/html/);
});

test('safeFetch follows redirects only to public URLs and re-validates every hop', async () => {
    const calls: string[] = [];
    const fetcher = createSafeFetcher({}, fakeDeps(async (url) => {
        calls.push(String(url));
        if (String(url) === 'https://example.com/start') return new Response(null, { status: 301, headers: { location: 'https://example.com/final' } });
        return okHtml();
    }));
    const result = await fetcher('https://example.com/start');
    assert.equal(result.ok, true);
    assert.equal(result.url, 'https://example.com/final');
    assert.equal(result.redirects, 1);
    assert.deepEqual(calls, ['https://example.com/start', 'https://example.com/final']);

    const toLoopback = createSafeFetcher({}, fakeDeps(async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:9/x' } })));
    const blocked = await toLoopback('https://example.com/start');
    assert.equal(blocked.ok, false);
    assert.equal(blocked.errorCode, 'SSRF');
    assert.match(blocked.error ?? '', /redirect to http:\/\/127\.0\.0\.1/);

    const relative = createSafeFetcher({}, fakeDeps(async (url) => (String(url) === 'https://example.com/a' ? new Response(null, { status: 307, headers: { location: '/b' } }) : okHtml())));
    const rel = await relative('https://example.com/a');
    assert.equal(rel.url, 'https://example.com/b');

    const loop = createSafeFetcher({ maxRedirects: 2 }, fakeDeps(async () => new Response(null, { status: 302, headers: { location: '/next' } })));
    const tooMany = await loop('https://example.com/a');
    assert.equal(tooMany.ok, false);
    assert.equal(tooMany.errorCode, 'HTTP');
    assert.match(tooMany.error ?? '', /more than 2 redirects/);
});

test('safeFetch enforces the response size cap (declared and streamed) and the timeout', async () => {
    const declared = createSafeFetcher({ maxBytes: 1024 }, fakeDeps(async () => new Response('x', { status: 200, headers: { 'content-length': String(2 * 1024 * 1024) } })));
    const big = await declared('https://example.com/');
    assert.equal(big.ok, false);
    assert.equal(big.errorCode, 'TOO_LARGE');

    const streamed = createSafeFetcher({ maxBytes: 4096 }, fakeDeps(async () => {
        const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
                controller.enqueue(new Uint8Array(2048).fill(65));
            },
        });
        return new Response(stream, { status: 200 });
    }));
    const tooBig = await streamed('https://example.com/');
    assert.equal(tooBig.ok, false);
    assert.equal(tooBig.errorCode, 'TOO_LARGE');
    assert.match(tooBig.error ?? '', /exceeded 4096/);

    const hanging = createSafeFetcher({ timeoutMs: 100 }, fakeDeps((_url, init) => new Promise<Response>((_resolve, reject) => {
        const fallback = setTimeout(() => reject(new Error('test fallback timeout')), 5_000);
        init?.signal?.addEventListener('abort', () => {
            clearTimeout(fallback);
            reject(Object.assign(new Error('This operation was aborted'), { name: 'TimeoutError' }));
        });
    })));
    const timedOut = await hanging('https://example.com/');
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.errorCode, 'TIMEOUT');

    const network = createSafeFetcher({}, fakeDeps(async () => {
        throw new TypeError('fetch failed');
    }));
    const failed = await network('https://example.com/');
    assert.equal(failed.ok, false);
    assert.equal(failed.errorCode, 'NETWORK');
});

test('safeFetch rejects hostnames that resolve to private addresses and DNS failures; validateDns=false skips resolution', async () => {
    const rebinding = createSafeFetcher({}, fakeDeps(async () => okHtml(), async () => [{ address: '10.0.0.5', family: 4 }]));
    const blocked = await rebinding('https://evil.example/');
    assert.equal(blocked.ok, false);
    assert.equal(blocked.errorCode, 'SSRF');
    assert.match(blocked.error ?? '', /resolves to private address 10\.0\.0\.5/);

    const dnsDown = createSafeFetcher({}, fakeDeps(async () => okHtml(), async () => {
        throw new Error('ENOTFOUND');
    }));
    const failed = await dnsDown('https://nx.example/');
    assert.equal(failed.ok, false);
    assert.equal(failed.errorCode, 'DNS');

    let lookedUp = 0;
    const skipped = createSafeFetcher({ validateDns: false }, fakeDeps(async () => okHtml(), async () => {
        lookedUp += 1;
        return [];
    }));
    const result = await skipped('https://example.com/');
    assert.equal(result.ok, true);
    assert.equal(lookedUp, 0);

    const ipLiteral = createSafeFetcher({}, fakeDeps(async () => okHtml(), async () => {
        throw new Error('lookup must not be called for IP literals');
    }));
    assert.equal((await ipLiteral('http://203.0.113.10/')).ok, true);
});


test('pinned DNS lookup returns only validated addresses and enforces the requested family (S3)', () => {
    const lookup = createPinnedLookup([{ address: '203.0.113.10', family: 4 }]);
    const single = (options: Record<string, unknown>): Promise<{ error: Error | null; address: unknown; family?: number }> =>
        new Promise((resolve) => {
            lookup('rebind.example', options as never, (error, address, family) => resolve({ error, address, family }));
        });
    return (async () => {
        const v4 = await single({ family: 4 });
        assert.equal(v4.error, null);
        assert.equal(v4.address, '203.0.113.10');
        assert.equal(v4.family, 4);
        const ipv4String = await single({ family: 'IPv4' });
        assert.equal(ipv4String.address, '203.0.113.10');
        const all = await single({ all: true, family: 0 });
        assert.deepEqual(all.address, [{ address: '203.0.113.10', family: 4 }]);
        const v6 = await single({ family: 6 });
        assert.ok(v6.error instanceof Error, 'family mismatch fails instead of falling back to system DNS');
        assert.equal((v6.error as NodeJS.ErrnoException).code, 'ENOTFOUND');
    })();
});

test('safeFetch pins the validated address into the Node request options and never re-resolves the hostname (S3)', async () => {
    let lookups = 0;
    let capturedLookup: SafeFetcherDeps['lookup'] | undefined;
    let pinnedResult: unknown;
    const fetcher = createSafeFetcher(
        {},
        {
            lookup: async () => {
                lookups += 1;
                return [{ address: '203.0.113.10', family: 4 }];
            },
            requestImpl: (url, options, callback) => {
                capturedLookup = options.lookup as never;
                const body = Readable.from([Buffer.from('pinned body')]);
                Object.assign(body, { statusCode: 200, headers: { 'content-type': 'text/plain', 'content-length': String('pinned body'.length) } });
                callback(body as unknown as IncomingMessage);
                return { on: () => undefined, end: () => undefined } as never;
            },
        },
    );
    // 先直接验证注入的 lookup 返回校验后的地址
    const result = await fetcher('http://rebind.example/page');
    assert.equal(result.ok, true, result.error);
    assert.equal(result.text, 'pinned body');
    assert.equal(lookups, 1, 'validation lookup ran exactly once');
    assert.ok(capturedLookup, 'request options must carry the pinned lookup');
    await new Promise<void>((resolve) => {
        (capturedLookup as (host: string, options: Record<string, unknown>, cb: (err: unknown, address: unknown, family?: number) => void) => void)('rebind.example', { family: 4 }, (error, address, family) => {
            pinnedResult = { error, address, family };
            resolve();
        });
    });
    assert.deepEqual(pinnedResult, { error: null, address: '203.0.113.10', family: 4 });
});


test('safeFetch Node path reads bounded bodies and follows redirects over real HTTP sockets with the pinned lookup present', async (t) => {
    const server = createServer((req, res) => {
        if (req.url === '/start') {
            res.writeHead(302, { location: '/final' });
            res.end('redirect body that must be discarded');
            return;
        }
        if (req.url === '/huge') {
            res.writeHead(200, { 'content-length': '999999' });
            res.end('x');
            return;
        }
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('final body');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as { port: number }).port;
    let sawLookup = false;
    const fetcher = createSafeFetcher(
        {},
        {
            lookup: async () => [{ address: '203.0.113.10', family: 4 }],
            requestImpl: (url, options, callback) => {
                if (typeof options.lookup === 'function') sawLookup = true;
                // 测试垫片：把 rebind.example 的请求转到本地回环服务器，保留路径与其它选项（含 pinned lookup 断言）
                return http.request(new URL(`http://127.0.0.1:${port}${url.pathname}`), { ...options, lookup: undefined }, callback);
            },
        },
    );
    const result = await fetcher('http://rebind.example/start');
    assert.equal(result.ok, true, result.error);
    assert.equal(result.text, 'final body');
    assert.equal(result.url, 'http://rebind.example/final');
    assert.equal(result.redirects, 1);
    assert.equal(sawLookup, true, 'node path receives the pinned lookup');

    // 按声明 Content-Length 预检超限
    const tooBig = createSafeFetcher(
        { maxBytes: 1024 },
        {
            lookup: async () => [{ address: '203.0.113.10', family: 4 }],
            requestImpl: (url, options, callback) => http.request(new URL(`http://127.0.0.1:${port}${url.pathname}`), { ...options, lookup: undefined }, callback),
        },
    );
    const capped = await tooBig('http://rebind.example/huge');
    assert.equal(capped.ok, false);
    assert.equal(capped.errorCode, 'TOO_LARGE');
});
