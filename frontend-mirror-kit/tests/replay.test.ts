import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { BlobStore } from '../src/blob-store.ts';
import { sanitizeHtmlForReplay } from '../src/replay-sanitize.ts';
import { startReplayServer, type RunningServer } from '../src/replay-server.ts';
import type { Manifest } from '../src/types.ts';
import { canonicalJsonString, sha256Hex, writeJsonAtomic } from '../src/utils.ts';

describe('content-addressed replay proxy', () => {
  it('preserves UTF-8 byte lengths in streamed Flight text after rewriting URLs', () => {
    const row = (text: string) => `1a:T${Buffer.byteLength(text).toString(16)},${text}`;
    const data = (origin: string) => `0:null\n${row(`<title>日本語 – 🌍</title>\n${origin}/docs`)}${row(`${origin}/logo`)}b:["${origin}/home"]\n`;
    const original = data('https://site.test');
    const split = original.indexOf('site.test') + 2;
    const chunks = [original.slice(0, split), original.slice(split)];
    for (const format of ['state.rsc.push(VALUE)', 'self.__next_f.push([1,VALUE])']) {
      const html = chunks.map(chunk => `<script>${format.replace('VALUE', JSON.stringify(chunk).replaceAll('<', '\\u003c'))}</script>`).join('');
      const result = sanitizeHtmlForReplay(html, { targetOrigin: 'https://site.test', externalOrigins: [], injectShim: false });
      const values = [...result.matchAll(/<script>(.*?)<\/script>/g)].map(m => JSON.parse(m[1]!.slice(format.indexOf('VALUE'), format.endsWith('])') ? -2 : -1)));
      assert.equal(values.length, 2);
      assert.equal(values.join(''), data(''));
      assert.ok(!result.includes('<title>'));
    }
  });

  it('keeps incomplete Flight data intact and never consumes a separate stream to complete it', () => {
    const incomplete = '2:T20,https://site.test/x';
    const other = '0:["https://site.test/another-page"]\n';
    const html = `<script>state.rsc.push(${JSON.stringify(incomplete)})</script>` +
      `<script>self.__next_f.push([1,${JSON.stringify(other)}])</script>`;
    const result = sanitizeHtmlForReplay(html, { targetOrigin: 'https://site.test', externalOrigins: [], injectShim: false });
    assert.ok(result.includes(JSON.stringify(incomplete)));
    assert.ok(result.includes(JSON.stringify('0:["/another-page"]\n')));
  });

  let rootDir = '';
  let replay: RunningServer;

  before(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'mirror-replay-'));
    const store = new BlobStore(rootDir);

    const rawHtml = `<!doctype html><html><head>
      <meta http-equiv="Content-Security-Policy" content="default-src https://site.test">
      <base href="https://site.test/sub/">
      <script src="https://cdn.site.test/app.mjs" integrity="sha384-fake" crossorigin="anonymous"></script>
    </head><body><h1>Raw Original</h1></body></html>`;
    const htmlBlob = await store.put(Buffer.from(rawHtml, 'utf8'));
    const mjsBlob = await store.put(Buffer.from(`export const deps = ["https://cdn.site.test/app.mjs", "https://cdn.site.test/missing.js"];`, 'utf8'));
    const wasmBlob = await store.put(Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
    const rscBlob = await store.put(Buffer.from('0:["$","div",null,{"children":"rsc"}]\n', 'utf8'));
    const gqlBlob = await store.put(Buffer.from(JSON.stringify({ data: { items: [1, 2, 3] } }), 'utf8'));
    const varsHash = sha256Hex(canonicalJsonString({ a: 1, b: 2 }));

    const manifest: Manifest = {
      schemaVersion: '1.0.0',
      capturedAt: new Date().toISOString(),
      targetOrigin: 'https://site.test',
      rights: { mode: 'owner', ownerTokenVerified: true, robotsTxtChecked: true, notes: 'test' },
      captureEngine: { primary: 'playwright-chromium', primaryVersion: 'test', sidecar: null, fallbackReasons: [] },
      viewports: [{ name: 'desktop', width: 1440, height: 900, deviceScaleFactor: 1 }],
      routes: [],
      assets: [
        {
          id: 'a1', url: 'https://site.test/', finalUrl: 'https://site.test/', redirectChain: [],
          method: 'GET', status: 200, contentType: 'text/html; charset=utf-8', resourceType: 'document',
          discoverySource: 'test', sourceTier: 'compiled module', sha256: htmlBlob.sha256,
          hashVerified: true, decodedBytes: htmlBlob.decodedBytes, blobPath: htmlBlob.blobPath,
          responseHeaders: {}, sourceMapAssetId: null, isRsc: false,
          varyBy: { accept: 'text/html,application/xhtml+xml,image/jxl,*/*;q=0.8' },
        },
        {
          id: 'a2', url: 'https://cdn.site.test/app.mjs', finalUrl: 'https://cdn.site.test/app.mjs', redirectChain: [],
          method: 'GET', status: 200, contentType: 'application/octet-stream', resourceType: 'script',
          discoverySource: 'test', sourceTier: 'compiled module', sha256: mjsBlob.sha256,
          hashVerified: true, decodedBytes: mjsBlob.decodedBytes, blobPath: mjsBlob.blobPath,
          responseHeaders: {}, sourceMapAssetId: null, isRsc: false,
        },
        {
          id: 'a3', url: 'https://site.test/mod.wasm', finalUrl: 'https://site.test/mod.wasm', redirectChain: [],
          method: 'GET', status: 200, contentType: 'application/octet-stream', resourceType: 'wasm',
          discoverySource: 'test', sourceTier: 'compiled module', sha256: wasmBlob.sha256,
          hashVerified: true, decodedBytes: wasmBlob.decodedBytes, blobPath: wasmBlob.blobPath,
          responseHeaders: {}, sourceMapAssetId: null, isRsc: false,
        },
        {
          id: 'a4', url: 'https://site.test/', finalUrl: 'https://site.test/', redirectChain: [],
          method: 'GET', status: 200, contentType: 'text/x-component; charset=utf-8', resourceType: 'fetch',
          discoverySource: 'test', sourceTier: 'compiled module', sha256: rscBlob.sha256,
          hashVerified: true, decodedBytes: rscBlob.decodedBytes, blobPath: rscBlob.blobPath,
          responseHeaders: {}, sourceMapAssetId: null, isRsc: true,
        },
      ],
      apiMocks: [
        {
          id: 'api-1', method: 'POST', url: 'https://site.test/api/graphql',
          matchKey: { pathname: '/api/graphql', sortedQuery: '', isRsc: false, graphqlOperation: 'GetItems', variablesSha256: varsHash },
          status: 200, contentType: 'application/json', blobPath: gqlBlob.blobPath, sha256: gqlBlob.sha256,
          fixturePath: 'rebuild-pack/api/mocks/GetItems.json',
        },
      ],
      integritySummary: { totalAssets: 4, hashChecked: 4, hashMatched: 4, rejectedSpaFallbacks: 0, lockedSkipped: 0, errors: 0 },
    };

    await writeJsonAtomic(join(rootDir, 'manifest.json'), manifest);
    replay = await startReplayServer({ rootDir, port: 0 });
  });

  after(async () => {
    await replay.close();
    await rm(rootDir, { recursive: true, force: true });
  });

  it('keeps root URLs consistent in markup and hydration data without rewriting lookalike hosts', () => {
    const html = String.raw`<link rel="canonical" href="https://site.test"><script>hydrate("{\"href\":\"https://site.test\"}")</script>` +
      '<a href="https://site.test?q=1">Root</a><a href="https://site.test.invalid/">External</a><img src="https://site.test//img/a">';
    const result = sanitizeHtmlForReplay(html, { targetOrigin: 'https://site.test', externalOrigins: [], injectShim: false });
    assert.equal(result, String.raw`<link rel="canonical" href="/"><script>hydrate("{\"href\":\"/\"}")</script>` +
      '<a href="/?q=1">Root</a><a href="https://site.test.invalid/">External</a><img src="/.//img/a">');
  });

  it('keeps captured base paths local and neutralizes unknown origins', () => {
    const options = { targetOrigin: 'https://site.test', externalOrigins: ['https://cdn.site.test'], injectShim: false };
    for (const [href, expected] of [
      ['//site.test/docs/', '/docs/'], ['https://site.test', '/'],
      ['https://cdn.site.test/styles/', '/__ext/cdn.site.test/styles/'],
      ['https://site.test.invalid/docs/', '/'], ['//unknown.test/a', '/'],
      ['https://site.test//other.test/sub/', '/.//other.test/sub/'],
    ]) {
      assert.equal(sanitizeHtmlForReplay(`<base href="${href}">`, options), `<base href="${expected}">`);
    }
  });

  it('replays a captured document in browsers with a different list of accepted image formats', async () => {
    for (const accept of ['text/html,application/xhtml+xml,image/avif,*/*;q=0.8', 'text/html', '*/*']) {
      const res = await fetch(replay.url, { headers: { accept } });
      assert.equal(res.status, 200);
      assert.match(await res.text(), /Raw Original/);
    }
    for (const accept of ['text/html;q=0, */*', 'application/json', 'text/x-component']) {
      assert.equal((await fetch(replay.url, { headers: { accept } })).status, 404);
    }
  });

  it('sanitizes HTML (strips SRI/CSP/crossorigin, preserves base path, rewrites CDN origin, injects offline CSP)', async () => {
    const res = await fetch(`${replay.url}/`);
    assert.equal(res.status, 200);
    const csp = res.headers.get('content-security-policy') ?? '';
    assert.ok(csp.includes("connect-src 'self'"));
    assert.ok(csp.includes("form-action 'none'"));
    assert.ok(csp.includes("frame-src 'self';"));
    assert.ok(csp.includes("object-src 'none'"));
    const body = await res.text();
    assert.ok(!body.includes('integrity='));
    assert.ok(!body.includes('crossorigin'));
    assert.ok(!body.includes('Content-Security-Policy'));
    assert.ok(body.includes('href="/sub/"'));
    assert.ok(body.includes('/__ext/cdn.site.test/app.mjs'));
    assert.ok(body.includes('data-mirror-shim="1"'));
  });

  it('localizes captured module preload URLs and leaves unknown URLs untouched', async () => {
    const res = await fetch(`${replay.url}/__ext/cdn.site.test/app.mjs`);
    assert.equal(await res.text(), 'export const deps = ["/__ext/cdn.site.test/app.mjs", "https://cdn.site.test/missing.js"];');
  });

  it('serves proxied external .mjs and .wasm with strict explicit MIME types', async () => {
    const mjs = await fetch(`${replay.url}/__ext/cdn.site.test/app.mjs`);
    assert.equal(mjs.status, 200);
    assert.equal(mjs.headers.get('content-type'), 'application/javascript; charset=utf-8');

    const wasm = await fetch(`${replay.url}/mod.wasm`);
    assert.equal(wasm.status, 200);
    assert.equal(wasm.headers.get('content-type'), 'application/wasm');
  });

  it('differentiates Next.js RSC requests from HTML requests on the same URL', async () => {
    const rsc = await fetch(`${replay.url}/`, { headers: { rsc: '1' } });
    assert.equal(rsc.status, 200);
    assert.ok((rsc.headers.get('content-type') ?? '').includes('text/x-component'));
    assert.ok((await rsc.text()).includes('"rsc"'));
  });

  it('matches GraphQL POST mocks independent of JSON key order', async () => {
    const res = await fetch(`${replay.url}/api/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operationName: 'GetItems', variables: { b: 2, a: 1 } }),
    });
    assert.equal(res.status, 200);
    const json = (await res.json()) as { data: { items: number[] } };
    assert.deepEqual(json.data.items, [1, 2, 3]);
  });

  for (const [name, operationName, variables] of [
    ['unknown operation', 'Other', { a: 1, b: 2 }],
    ['different variables', 'GetItems', { a: 2 }],
    ['missing operation', undefined, {}],
  ] as const) {
    it(`never substitutes an unrelated GraphQL response: ${name}`, async () => {
      const res = await fetch(`${replay.url}/api/graphql`, {
        method: 'POST', body: JSON.stringify({ operationName, variables }),
      });
      assert.equal(res.status, 404);
    });
  }

  it('blackholes analytics URLs with 204', async () => {
    const res = await fetch(`${replay.url}/__ext/www.google-analytics.com/g/collect`);
    assert.equal(res.status, 204);
  });

  it('returns genuine 404 for missing .js and SPA fallback for extensionless HTML navigation', async () => {
    const missingJs = await fetch(`${replay.url}/does-not-exist.js`);
    assert.equal(missingJs.status, 404);

    const spaRoute = await fetch(`${replay.url}/dashboard/settings`, { headers: { accept: 'text/html' } });
    assert.equal(spaRoute.status, 200);
    assert.equal(spaRoute.headers.get('x-mirror-spa-fallback'), '1');
  });
});
