import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { BlobStore } from '../src/blob-store.ts';
import { ResumableFetcher } from '../src/fetcher.ts';
import { validateMagicBytes } from '../src/integrity.ts';
import { assertUrlAllowed } from '../src/utils.ts';

const VALID_ESM = 'export const answer = 42;\n';
const VALID_WASM = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
const VALID_WASM_BAD = Buffer.from('not really wasm bytes');

it('validates negotiated image formats against the response type even on legacy URLs', () => {
  const avif = Buffer.from('00000018667479706176696600000000617669666d696631', 'hex');
  const webp = Buffer.from('RIFF0000WEBP');
  for (const path of ['photo.jpg', 'logo.png']) {
    const url = `https://example.test/${path}?auto=format`;
    assert.ok(validateMagicBytes(avif, url, 'image/avif').ok);
    assert.ok(validateMagicBytes(webp, url, 'image/webp; foo=bar').ok);
    assert.equal(validateMagicBytes(webp, url, 'image/avif').ok, false);
    assert.equal(validateMagicBytes(avif, url, 'application/octet-stream').ok, false);
  }
  assert.equal(validateMagicBytes(webp, 'https://example.test/photo.avif', 'image/avif').ok, false);
});

describe('T0 integrity and fetcher self-test (12 cases + SSRF gate)', () => {
  let server: Server;
  let baseUrl = '';
  let rootDir = '';
  const hitCounts = new Map<string, number>();

  before(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'mirror-t0-'));
    server = createServer((req, res) => {
      const path = req.url ?? '/';
      hitCounts.set(path, (hitCounts.get(path) ?? 0) + 1);
      const hits = hitCounts.get(path)!;

      if (path === '/slow-body.js') {
        res.writeHead(200, { 'content-type': 'application/javascript' });
        res.write('const x=');
        setTimeout(() => res.end('1;'), 500);
        return;
      }
      if (path === '/valid.mjs') {
        res.writeHead(200, { 'content-type': 'application/javascript' });
        res.end(VALID_ESM);
        return;
      }
      if (path === '/spa-fallback.js') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body>SPA shell</body></html>');
        return;
      }
      if (path === '/empty.js') {
        res.writeHead(200, { 'content-type': 'application/javascript' });
        res.end('');
        return;
      }
      if (path === '/truncated.js') {
        res.writeHead(200, { 'content-type': 'application/javascript', 'content-length': '500' });
        res.write('short');
        setTimeout(() => res.socket?.destroy(), 20);
        return;
      }
      if (path === '/locked-401.js') {
        res.writeHead(401);
        res.end('unauthorized');
        return;
      }
      if (path === '/locked-403.js') {
        res.writeHead(403);
        res.end('forbidden');
        return;
      }
      if (path === '/missing.js') {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      if (path === '/rate-limited.js') {
        if (hits === 1) {
          res.writeHead(429, { 'retry-after': '0' });
          res.end('slow down');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/javascript' });
        res.end('export const retried = true;\n');
        return;
      }
      if (path === '/flaky-500.js') {
        if (hits <= 2) {
          res.writeHead(500);
          res.end('transient failure');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/javascript' });
        res.end('export const recovered = true;\n');
        return;
      }
      if (path === '/protected-page') {
        res.writeHead(302, { location: '/login' });
        res.end();
        return;
      }
      if (path === '/bad.wasm') {
        res.writeHead(200, { 'content-type': 'application/wasm' });
        res.end(VALID_WASM_BAD);
        return;
      }
      if (path === '/good.wasm') {
        res.writeHead(200, { 'content-type': 'application/wasm' });
        res.end(VALID_WASM);
        return;
      }
      if (path === '/resume-b.js') {
        res.writeHead(200, { 'content-type': 'application/javascript' });
        res.end('export const b = 2;\n');
        return;
      }
      res.writeHead(404);
      res.end('unknown');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (typeof addr !== 'object' || !addr) throw new Error('Failed to bind test server');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    await rm(rootDir, { recursive: true, force: true });
  });

  function makeFetcher(dir: string): ResumableFetcher {
    return new ResumableFetcher({
      rootDir: dir,
      store: new BlobStore(dir),
      allowLocal: true,
      maxConcurrency: 2,
      maxRequestsPerSecond: 100,
      maxRetries: 2,
    });
  }

  it('1. accepts valid ESM module and stores content-addressed blob', async () => {
    const fetcher = makeFetcher(rootDir);
    const res = await fetcher.fetchOne(`${baseUrl}/valid.mjs`, 'asset-1', 't0');
    assert.equal(res.status, 'ok');
    assert.ok(res.record?.sha256);
    assert.equal(res.record.hashVerified, true);
    assert.equal(res.record.contentType, 'application/javascript; charset=utf-8');
  });

  it('2. rejects HTTP 200 HTML returned for .js as spa-fallback', async () => {
    const fetcher = makeFetcher(rootDir);
    const res = await fetcher.fetchOne(`${baseUrl}/spa-fallback.js`, 'asset-2', 't0');
    assert.equal(res.status, 'spa-fallback');
  });

  it('rejects an expected hash mismatch instead of committing a successful checkpoint', async () => {
    const fetcher = makeFetcher(rootDir);
    const res = await fetcher.fetchOne(`${baseUrl}/valid.mjs`, 'bad-hash', 't0', 'a'.repeat(64));
    assert.equal(res.status, 'corrupt');
    assert.equal(res.record, undefined);
    assert.ok((await fetcher.fetchOne(`${baseUrl}/valid.mjs`, 'retry', 't0')).record);
  });

  it('enforces the request deadline after headers arrive', async () => {
    const fetcher = new ResumableFetcher({ rootDir, store: new BlobStore(rootDir), allowLocal: true, timeoutMs: 100, maxRetries: 0 });
    assert.equal((await fetcher.fetchOne(`${baseUrl}/slow-body.js`, 'slow', 't0')).status, 'error');
  });

  it('3. rejects empty response body', async () => {
    const fetcher = makeFetcher(rootDir);
    const res = await fetcher.fetchOne(`${baseUrl}/empty.js`, 'asset-3', 't0');
    assert.equal(res.status, 'empty');
  });

  it('4. detects truncated response shorter than Content-Length', async () => {
    const fetcher = makeFetcher(rootDir);
    const res = await fetcher.fetchOne(`${baseUrl}/truncated.js`, 'asset-4', 't0');
    assert.ok(res.status === 'truncated' || res.status === 'error');
  });

  it('5. treats 401 and 403 as terminal locked without retrying', async () => {
    const fetcher = makeFetcher(rootDir);
    const r401 = await fetcher.fetchOne(`${baseUrl}/locked-401.js`, 'asset-5a', 't0');
    const r403 = await fetcher.fetchOne(`${baseUrl}/locked-403.js`, 'asset-5b', 't0');
    assert.equal(r401.status, 'locked');
    assert.equal(r403.status, 'locked');
    assert.equal(hitCounts.get('/locked-401.js'), 1);
    assert.equal(hitCounts.get('/locked-403.js'), 1);
  });

  it('6. treats 404 as terminal missing without retrying', async () => {
    const fetcher = makeFetcher(rootDir);
    const res = await fetcher.fetchOne(`${baseUrl}/missing.js`, 'asset-6', 't0');
    assert.equal(res.status, 'missing');
    assert.equal(hitCounts.get('/missing.js'), 1);
  });

  it('7. retries 429 honoring Retry-After and succeeds', async () => {
    const fetcher = makeFetcher(rootDir);
    const res = await fetcher.fetchOne(`${baseUrl}/rate-limited.js`, 'asset-7', 't0');
    assert.equal(res.status, 'ok');
    assert.equal(hitCounts.get('/rate-limited.js'), 2);
  });

  it('8. retries transient 500 twice and succeeds on 3rd attempt', async () => {
    const fetcher = makeFetcher(rootDir);
    const res = await fetcher.fetchOne(`${baseUrl}/flaky-500.js`, 'asset-8', 't0');
    assert.equal(res.status, 'ok');
    assert.equal(hitCounts.get('/flaky-500.js'), 3);
  });

  it('9. stops on login redirect as terminal locked', async () => {
    const fetcher = makeFetcher(rootDir);
    const res = await fetcher.fetchOne(`${baseUrl}/protected-page`, 'asset-9', 't0');
    assert.equal(res.status, 'locked');
    assert.equal(hitCounts.get('/login'), undefined);
  });

  it('10. rejects invalid wasm magic bytes and accepts valid wasm', async () => {
    const fetcher = makeFetcher(rootDir);
    const bad = await fetcher.fetchOne(`${baseUrl}/bad.wasm`, 'asset-10a', 't0');
    const good = await fetcher.fetchOne(`${baseUrl}/good.wasm`, 'asset-10b', 't0');
    assert.equal(bad.status, 'corrupt');
    assert.equal(good.status, 'ok');
  });

  it('11. skips already hash-matched cached asset without refetching', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mirror-t0-cache-'));
    try {
      const fetcher = makeFetcher(dir);
      const first = await fetcher.fetchOne(`${baseUrl}/valid.mjs`, 'asset-11', 't0');
      assert.equal(first.status, 'ok');
      const hitsBefore = hitCounts.get('/valid.mjs');
      const second = await fetcher.fetchOne(`${baseUrl}/valid.mjs`, 'asset-11', 't0', first.record?.sha256);
      assert.equal(second.status, 'ok');
      assert.equal(second.skippedCached, true);
      assert.equal(hitCounts.get('/valid.mjs'), hitsBefore);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('12. resumes from saved checkpoint state and fetches only missing URLs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mirror-t0-resume-'));
    try {
      const f1 = makeFetcher(dir);
      await f1.fetchBatch([`${baseUrl}/valid.mjs`], 1, 't0');
      const hitsBefore = hitCounts.get('/valid.mjs');

      const f2 = makeFetcher(dir);
      await f2.loadState();
      const batch = await f2.fetchBatch([`${baseUrl}/valid.mjs`, `${baseUrl}/resume-b.js`], 2, 't0');
      assert.equal(batch.skippedCached, 1);
      assert.equal(batch.records.length, 1);
      assert.equal(hitCounts.get('/valid.mjs'), hitsBefore);
      assert.equal(hitCounts.get('/resume-b.js'), 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('SSRF guard blocks loopback and cloud-metadata IPs unless allowLocal is true', () => {
    assert.throws(() => assertUrlAllowed('http://127.0.0.1:8080/', false));
    assert.throws(() => assertUrlAllowed('http://169.254.169.254/latest/meta-data/', false));
    assert.throws(() => assertUrlAllowed('http://10.0.0.1/', false));
    assert.ok(assertUrlAllowed('http://127.0.0.1:8080/', true));
    assert.ok(assertUrlAllowed('https://example.com/', false));
  });
});
