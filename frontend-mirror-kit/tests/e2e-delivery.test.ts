import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { chromium } from 'playwright';
import { BlobStore } from '../src/blob-store.ts';
import { captureSite } from '../src/capture.ts';
import { discoverAndFetch } from '../src/discover.ts';
import { ResumableFetcher } from '../src/fetcher.ts';
import { buildRebuildPack } from '../src/pack.ts';
import { startReplayServer } from '../src/replay-server.ts';
import type { Manifest } from '../src/types.ts';
import { verifyMirrorOrRebuild } from '../src/verify.ts';

describe('browser delivery versus build sources', () => {
  const map = (sources: string[], sourcesContent?: (string | null)[]) => JSON.stringify({ version: 3, sources, sourcesContent, mappings: '' });
  const inline = Buffer.from(map(['src/theme.scss'], ['$ink: #123;'])).toString('base64');
  const svg = (color: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="${color}"/></svg>`;
  const files = new Map<string, [string, string | Buffer]>([
    ['/', ['text/html', `<!doctype html><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/style.css">
      <picture><source media="(max-width: 500px)" srcset="/small.svg"><img src="/large.svg"></picture>
      <main>Waiting</main><script type="module" src="/main.js"></script>`]],
    ['/main.js', ['text/javascript', `import './helper.js';
      const worker = new Worker('/' + ['computed', 'worker'].join('-') + '.js');
      const message = new Promise(resolve => worker.onmessage = e => resolve(e.data));
      await WebAssembly.instantiateStreaming(fetch('/calc.wasm'));
      document.querySelector('main').textContent = await message + ' / WASM ready';
      if (false) import('./deferred.mjs');
      //# sourceMappingURL=ignored.map`]],
    ['/entry-map?v=2', ['application/json', map(['src/main.ts'])]],
    ['/helper.js', ['text/javascript', `export const x = 1;\n//# sourceMappingURL=helper.js.map`]],
    ['/helper.js.map', ['application/json', map(['src/helper.ts', 'src/optional.ts'], ['export const x: number = 1;', null])]],
    ['/computed-worker.js', ['text/javascript', `postMessage('Worker ready')`]],
    ['/calc.wasm', ['application/wasm', Buffer.from([0, 97, 115, 109, 1, 0, 0, 0])]],
    ['/deferred.mjs', ['text/javascript', `export { value } from './nested.js';`]],
    ['/nested.js', ['text/javascript', `export const value = 7;`]],
    ['/style.css', ['text/css', `main{color:#123}.unused{background:url(/unused.svg)}\n/*# sourceMappingURL=data:application/json;base64,${inline} */`]],
    ['/large.svg', ['image/svg+xml', svg('blue')]], ['/small.svg', ['image/svg+xml', svg('red')]],
    ['/unused.svg', ['image/svg+xml', svg('green')]],
  ]);
  const hits: string[] = [];
  const server = createServer((req, res) => {
    const url = req.url!;
    hits.push(url);
    const file = files.get(url);
    if (!file) { res.writeHead(404).end(); return; }
    if (url === '/main.js') res.setHeader('SourceMap', '/entry-map?v=2');
    res.writeHead(200, { 'content-type': file[0] }).end(file[1]);
  });
  let rootDir: string;
  let manifest: Manifest;
  const asset = (path: string) => manifest.assets.find(a => a.url === manifest.targetOrigin + path);
  before(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'mirror-delivery-'));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    manifest = await captureSite({ url: `http://127.0.0.1:${addr.port}/`, outDir: rootDir, allowLocal: true,
      maxRoutes: 1, maxScrollSteps: 0, maxSafeClicks: 0, viewports: [
        { name: 'wide', width: 800, height: 450, deviceScaleFactor: 1 },
        { name: 'narrow', width: 390, height: 600, deviceScaleFactor: 1 },
      ] });
  });
  after(async () => {
    if (server.listening) server.close();
    await rm(rootDir, { recursive: true, force: true });
  });
  it('captures both picture choices and a dynamically named worker at runtime', () => {
    for (const path of ['/small.svg', '/large.svg', '/computed-worker.js']) assert.equal(asset(path)?.discoverySource, 'runtime-navigation', path);
    assert.deepEqual(asset('/small.svg')?.observedIn, ['narrow']);
    assert.deepEqual(asset('/large.svg')?.observedIn, ['wide']);
    assert.deepEqual(asset('/computed-worker.js')?.observedIn, ['wide', 'narrow']);
  });
  it('keeps a fetched WASM module binary, outside the text API mocks', () => {
    assert.equal(asset('/calc.wasm')?.resourceType, 'wasm');
    assert.ok(!manifest.apiMocks.some(m => m.url.endsWith('.wasm')));
  });
  it('discovers deferred imports, re-exports and unused CSS resources separately', () => {
    for (const path of ['/deferred.mjs', '/nested.js', '/unused.svg']) assert.match(asset(path)?.discoverySource ?? '', /^static-discovery/);
  });
  it('prefers the SourceMap header over the annotation, including an extensionless map', () => {
    assert.equal(asset('/entry-map?v=2')?.id, asset('/main.js')?.sourceMapAssetId);
    assert.ok(!hits.includes('/ignored.map'));
  });
  it('rebuilds discovery records from a warm checkpoint without losing nested modules', async () => {
    const store = new BlobStore(rootDir);
    const fetcher = new ResumableFetcher({ rootDir, store, allowLocal: true });
    await fetcher.loadState();
    const before = hits.length;
    const result = await discoverAndFetch({ store, fetcher, targetOrigin: manifest.targetOrigin,
      existingAssets: manifest.assets.filter(a => a.discoverySource === 'runtime-navigation') });
    assert.ok(result.addedAssets.some(a => a.url.endsWith('/nested.js')));
    assert.equal(hits.slice(before).filter(path => files.has(path)).length, 0);
  });
  it('exports decoded bytes with provenance, retaining compiled code even for incomplete maps', async () => {
    const pack = await buildRebuildPack(rootDir);
    const index = JSON.parse(await readFile(join(rootDir, 'rebuild-pack/code/delivery.json'), 'utf8'));
    for (const [path, [, data]] of files) {
      const item = index.files.find((f: { url: string }) => f.url === manifest.targetOrigin + path);
      assert.ok(item?.outputPath, path);
      assert.deepEqual(await readFile(join(rootDir, item.outputPath)), Buffer.from(data));
      assert.equal(item.discoverySource, asset(path)?.discoverySource);
    }
    assert.equal(pack.exactSourceCount, 2);
    assert.equal(index.files.length, files.size);
    assert.equal(index.files.filter((f: { discoverySource: string }) => f.discoverySource === 'runtime-navigation').length, 8);
    assert.deepEqual(index.sources.map((s: { originalSource: string }) => s.originalSource).sort(), ['src/helper.ts', 'src/theme.scss']);
    assert.ok(index.compiled.some((f: { originalSource: string }) => f.originalSource.endsWith('/main.js')));
  });
  it('replays the worker and WASM with the fixture server stopped', async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    const replay = await startReplayServer({ rootDir, port: 0 });
    try {
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage();
        await page.goto(replay.url);
        await page.getByText('Worker ready / WASM ready', { exact: true }).waitFor({ timeout: 3000 });
      } finally { await browser.close(); }
      const report = await verifyMirrorOrRebuild({ rootDir, candidateOrigin: replay.url, reloads: 1 });
      assert.equal(report.overallStatus, 'passed', JSON.stringify(report));
    } finally { await replay.close(); }
  });
});
