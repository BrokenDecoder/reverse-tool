import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { captureSite } from '../src/capture.ts';
import { buildRebuildPack } from '../src/pack.ts';
import { startReplayServer } from '../src/replay-server.ts';
import { verifyMirrorOrRebuild } from '../src/verify.ts';

const viewports = [
  { name: 'wide', width: 800, height: 480, deviceScaleFactor: 1 },
  { name: 'phone', width: 375, height: 560, deviceScaleFactor: 1, isMobile: true, hasTouch: true },
];

async function offlineSite(t: TestContext, pages: Record<string, string>, maxRoutes: number, maxScrollSteps = 0) {
  const dir = await mkdtemp(join(tmpdir(), 'kit-coverage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const site = createServer((req, res) => {
    const path = req.url!;
    const body = pages[path];
    if (body === undefined) return res.writeHead(404).end();
    if (path.endsWith('.css')) return res.writeHead(200, { 'content-type': 'text/css' }).end(body);
    if (path.endsWith('.json')) return res.writeHead(200, { 'content-type': 'application/json' }).end(body);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">` +
      body.replaceAll('{origin}', `http://${req.headers.host}`));
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  const address = site.address();
  assert.ok(address && typeof address !== 'string');
  const url = `http://127.0.0.1:${address.port}`;
  const manifest = await captureSite({ url, outDir: dir, allowLocal: true, rightsMode: 'owner',
    maxRoutes, maxScrollSteps, viewports, runStaticDiscovery: false }).finally(async () => {
      site.close();
      site.closeAllConnections();
      await once(site, 'close');
    });
  assert.equal(site.listening, false);
  const packed = await buildRebuildPack(dir);
  const replay = await startReplayServer({ rootDir: dir, port: 0 });
  const report = await verifyMirrorOrRebuild({ rootDir: dir, candidateOrigin: replay.url, reloads: 1,
    verifyInteractions: true }).finally(() => replay.close());
  assert.equal(report.overallStatus, 'passed', JSON.stringify(report.results.map(r => [r.viewport, r.attempts[0]?.failures])));
  assert.equal(report.results.length, manifest.routes.length * viewports.length);
  assert.deepEqual(report.coverage, manifest.coverage);
  for (const r of report.results) {
    assert.equal(r.pixelMismatchRatio, 0, r.viewport);
    assert.deepEqual(r.externalRequestsBlocked, []);
  }
  return { manifest, dir, report, packed, paths: manifest.routes.map(r => r.url.slice(url.length)) };
}

it('documentation: keeps the base directory for styles and nested navigation', async t => {
  const { paths } = await offlineSite(t, {
    '/': '<base href="{origin}/manual/"><link rel="stylesheet" href="docs.css"><a href="start">Start</a>',
    '/manual/docs.css': 'body { background: #abc; } a { font-size: 30px; }',
    '/manual/start': '<main><h1>Getting started</h1></main>',
  }, 2);
  assert.deepEqual(paths, ['/', '/manual/start']);
});

it('travel directory: finds phone-only and expanded menu destinations within the route limit', async t => {
  const { paths, report, manifest, packed } = await offlineSite(t, {
    '/': `<main><h1>Travel</h1><nav></nav></main><script>
      if (innerWidth < 500) {
        const nav = document.querySelector('nav');
        nav.innerHTML = '<a download href="/archive">Download</a><a href="/map.json">Data</a><a href="https://example.invalid/">Away</a><a href="/map">Map</a><button aria-expanded="false">Trips</button>';
        nav.querySelector('button').onclick = function () {
          this.setAttribute('aria-expanded', 'true');
          nav.insertAdjacentHTML('beforeend', '<a href="/map#key">Key</a><a href="/trips?day=1">Today</a><a href="/later">Later</a>');
        };
      }
    </script>`,
    '/map': '<main>Station map</main>',
    '/trips?day=1': '<main>Day one</main>',
  }, 3);
  assert.deepEqual(paths, ['/', '/map', '/trips?day=1']);
  assert.equal(manifest.coverage?.routeLimitReached, true);
  assert.match(await readFile(packed.briefPath, 'utf8'), /Route limit reached/);
  assert.equal(report.results.find(r => r.viewport === 'home:phone')?.attempts[0]?.interactionsChecked, 1);
});

it('news feed: captures all progressively loaded articles in both profiles', async t => {
  const { manifest, dir } = await offlineSite(t, {
    '/': `<style>body{margin:0}article{height:120vh}</style><main><article>Headlines</article></main>
      <script>
        let next = 1;
        addEventListener('scroll', async () => {
          if (scrollY + innerHeight < document.documentElement.scrollHeight - 1 || next > 3) return;
          const response = await fetch('/story-' + next++ + '.json');
          const story = await response.json();
          document.querySelector('main').insertAdjacentHTML('beforeend', '<article>' + story.title + '</article>');
        });
      </script>`,
    '/story-1.json': '{"title":"Weather"}',
    '/story-2.json': '{"title":"Science"}',
    '/story-3.json': '{"title":"Sports"}',
  }, 1, 9);
  assert.deepEqual(manifest.coverage?.incompleteScrolls, []);
  for (const vp of viewports) {
    const file = manifest.routes[0]!.rebuildPack.postJsDomByViewport![vp.name]!;
    assert.match(await readFile(join(dir, file), 'utf8'), /<article>Sports<\/article>/);
    const requests = manifest.assets.filter(a => a.resourceType === 'fetch' && a.observedIn?.includes(vp.name));
    assert.equal(requests.length, 3);
  }
});

it('reports a partial sweep even when the offline screenshots match', async t => {
  const { manifest, packed } = await offlineSite(t, {
    '/': '<main style="height:300vh">Long read</main>',
  }, 1, 1);
  assert.deepEqual(manifest.coverage, { routeLimitReached: false, accessBlocks: [], incompleteScrolls: [
    { routeSlug: 'home', viewport: 'wide', steps: 1 },
    { routeSlug: 'home', viewport: 'phone', steps: 1 },
  ] });
  assert.match(await readFile(packed.briefPath, 'utf8'), /2 incomplete scrolls/);
});
