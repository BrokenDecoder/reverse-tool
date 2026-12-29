import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { captureSite } from '../src/capture.ts';
import { buildRebuildPack } from '../src/pack.ts';
import { startReplayServer } from '../src/replay-server.ts';
import { verifyMirrorOrRebuild } from '../src/verify.ts';

describe('end-to-end local SPA pipeline (capture -> discover -> pack -> replay -> verify)', () => {
  let siteServer: Server;
  let siteUrl = '';
  let outDir = '';

  before(async () => {
    outDir = await mkdtemp(join(tmpdir(), 'mirror-e2e-'));
    const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Fixture SPA</title>
  <link rel="stylesheet" href="/app.css" />
</head>
<body>
  <header id="hdr"><nav><a href="/">Home</a></nav></header>
  <main id="main">
    <h1>Mirror Fixture</h1>
    <svg viewBox="0 0 24 24" width="24" height="24"><rect x="2" y="2" width="20" height="20" fill="#2563eb"></rect></svg>
    <svg viewBox="0 0 24 24" width="24" height="24"><rect x="2" y="2" width="20" height="20" fill="#2563eb"></rect></svg>
    <button role="tab" id="tab-details">Details</button>
    <div id="items">Loading...</div>
  </main>
  <footer id="ftr">Footer</footer>
  <script type="module" src="/app.mjs"></script>
</body>
</html>`;
    const css = `
      body { font-family: Arial, sans-serif; color: #111827; background: #f8fafc; margin: 0; }
      header { padding: 16px 24px; background: #ffffff; border-bottom: 1px solid #e2e8f0; }
      main { max-width: 960px; margin: 0 auto; padding: 32px 24px; }
      footer { padding: 16px 24px; color: #475569; }
      button { padding: 8px 14px; border-radius: 6px; border: 1px solid #2563eb; background: #2563eb; color: #ffffff; }
    `;
    const appMjs = `
      const __vite__mapDeps = () => ["./unvisited-chunk.js"];
      const res = await fetch('/api/items');
      const data = await res.json();
      document.getElementById('items').textContent = data.items.map(i => i.title).join(', ');
      document.getElementById('tab-details').addEventListener('click', async () => {
        const mod = await import('./lazy-tab.mjs');
        document.getElementById('items').textContent = mod.label;
      });
      //# sourceMappingURL=app.mjs.map
    `;
    const appMap = JSON.stringify({
      version: 3,
      sources: ['src/app.ts'],
      sourcesContent: ['export const appName = "FixtureSPA";\n'],
      mappings: '',
    });
    const pricingHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Pricing</title>
  <link rel="stylesheet" href="/app.css" />
</head>
<body>
  <header id="hdr"><nav><a href="/">Home</a></nav></header>
  <main id="main"><h1>Pricing Plans</h1><p>Starter and Pro</p></main>
  <footer id="ftr">Footer</footer>
</body>
</html>`;
    const lazyTab = `export const label = 'Lazy tab loaded';\n`;
    const unvisited = `export const hiddenChunk = true;\n`;

    siteServer = createServer((req, res) => {
      const urlPath = (req.url ?? '/').split('?')[0];
      if (urlPath === '/robots.txt') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(`User-agent: *\nSitemap: http://127.0.0.1:${(serverAddrPort(siteServer))}/sitemap-extra.xml\n`);
        return;
      }
      if (urlPath === '/sitemap-extra.xml') {
        res.writeHead(200, { 'content-type': 'application/xml; charset=utf-8' });
        res.end(`<?xml version="1.0"?><urlset><url><loc>http://127.0.0.1:${serverAddrPort(siteServer)}/pricing</loc></url></urlset>`);
        return;
      }
      if (urlPath === '/pricing') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(pricingHtml); return; }
      if (urlPath === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html); return; }
      if (urlPath === '/app.css') { res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' }); res.end(css); return; }
      if (urlPath === '/app.mjs') { res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' }); res.end(appMjs); return; }
      if (urlPath === '/app.mjs.map') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(appMap); return; }
      if (urlPath === '/lazy-tab.mjs') { res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' }); res.end(lazyTab); return; }
      if (urlPath === '/unvisited-chunk.js') { res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' }); res.end(unvisited); return; }
      if (urlPath === '/api/items') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ items: [{ id: 1, title: 'Alpha' }, { id: 2, title: 'Beta' }] })); return; }
      res.writeHead(404);
      res.end('missing');
    });
    const serverAddrPort = (srv: Server): number => {
      const a = srv.address();
      return typeof a === 'object' && a ? a.port : 0;
    };
    await new Promise<void>((resolve) => siteServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = siteServer.address();
    if (typeof addr !== 'object' || !addr) throw new Error('Failed to bind fixture server');
    siteUrl = `http://127.0.0.1:${addr.port}/`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => siteServer.close((e) => (e ? reject(e) : resolve())));
    await rm(outDir, { recursive: true, force: true });
  });

  it('captures runtime + static chunks, builds AI Rebuild Pack, and passes offline visual verification', async () => {
    const manifest = await captureSite({
      url: siteUrl,
      outDir,
      allowLocal: true,
      maxRoutes: 2,
      maxScrollSteps: 2,
      maxSafeClicks: 2,
      rightsMode: 'owner',
      verifyStaticHashes: true,
    });

    assert.equal(manifest.rights.ownerTokenVerified, false);
    assert.equal(manifest.rights.robotsTxtChecked, true);
    assert.equal(manifest.integritySummary.hashMatched, manifest.assets.length);
    const checks = manifest.integritySummary.independentChecks;
    assert.ok(checks && checks.checked >= 3);
    assert.equal(checks.checked, checks.matched);

    const assetUrls = manifest.assets.map((a) => new URL(a.finalUrl).pathname);
    assert.ok(assetUrls.includes('/app.mjs'), 'should capture entry ES module');
    assert.ok(assetUrls.includes('/lazy-tab.mjs'), 'should capture lazy chunk from safe tab click or AST discovery');
    assert.ok(assetUrls.includes('/unvisited-chunk.js'), 'should capture unvisited chunk from Vite __vite__mapDeps');
    assert.ok(assetUrls.includes('/app.mjs.map'), 'should capture public source map');
    assert.ok(manifest.apiMocks.length >= 1, 'should capture /api/items mock');
    assert.ok(manifest.routes.some((r) => new URL(r.url).pathname === '/pricing'), 'should crawl /pricing discovered via robots.txt -> sitemap-extra.xml');

    const homeRoute = manifest.routes.find((r) => new URL(r.url).pathname === '/')!;
    const interactions = JSON.parse(await readFile(join(outDir, homeRoute.rebuildPack.interactions), 'utf8')) as {
      stateDiff?: { addedText?: string[] };
    }[];
    assert.ok(
      interactions.some((it) => (it.stateDiff?.addedText ?? []).some((t) => t.includes('Lazy tab loaded'))),
      `expected before/after interaction diff to contain "Lazy tab loaded": ${JSON.stringify(interactions)}`,
    );

    const packed = await buildRebuildPack(outDir);
    assert.equal(packed.exactSourceCount, 1);
    assert.ok(packed.wakaruModuleCount >= 1 || packed.cleanModuleCount >= 1, 'should emit parsed app JS modules');
    assert.ok(packed.interactionDiffCount >= 1, 'should count interaction diffs in pack result');
    assert.equal(packed.svgCount, 1);
    assert.equal(packed.secretFindings.length, 0);

    const brief = await readFile(packed.briefPath, 'utf8');
    assert.ok(brief.includes('Untrusted Data Notice'));
    const semanticDom = await readFile(join(outDir, homeRoute.rebuildPack.semanticDom), 'utf8');
    assert.equal((semanticDom.match(/data-svg-ref="svg-001"/g) ?? []).length, 2);

    const replay = await startReplayServer({ rootDir: outDir, port: 0 });
    try {
      const report = await verifyMirrorOrRebuild({
        rootDir: outDir,
        candidateOrigin: replay.url,
        reloads: 3,
        verifyInteractions: true,
      });
      assert.equal(report.overallStatus, 'passed', JSON.stringify(report, null, 2));
      for (const r of report.results) {
        assert.equal(r.externalRequestsBlocked.length, 0);
        assert.equal(r.reloadsPassed, 3);
        assert.equal(r.attempts.length, 3);
        assert.ok(r.attempts.every(a => a.images.above?.dimensionsMatch && a.images.full?.dimensionsMatch));
        if (r.viewport === 'home:desktop') assert.ok(r.attempts.every(a => a.interactionsChecked > 0));
      }
    } finally {
      await replay.close();
    }
  });
});
