import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import { captureSite } from '../src/capture.ts';
import { buildRebuildPack } from '../src/pack.ts';
import { comparePngBuffers } from '../src/visual.ts';

it('requires an explicit owner or licensed declaration before exporting static pages', async () => {
  for (const rightsMode of [undefined, 'study'] as const) {
    await assert.rejects(captureSite({ url: 'https://site.test', outDir: '.', rightsMode, staticExport: true }), /requires --rights/);
  }
});

it('exports editable HTML with scoped CSS, a local image and a frame without the original application', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kit-static-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const image = new PNG({ width: 32, height: 32 });
  image.data.fill(255);
  const server = createServer((req, res) => {
    if (req.url === '/badge.png') return res.writeHead(200, { 'content-type': 'image/png' }).end(PNG.sync.write(image));
    if (req.url === '/store.css') return res.writeHead(200, { 'content-type': 'text/css' })
      .end('body {background: beige;} @media (max-width:400px){body {background: pink;}}');
    if (req.url === '/product') return res.writeHead(200, { 'content-type': 'text/html' })
      .end('<!doctype html><strong>Apples</strong><script>document.querySelector("strong").textContent="Pears"</script>');
    if (req.url !== '/') return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><html lang="en"><head>
      <meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/store.css"></head>
      <body><div id="host"></div><img src="/badge.png" alt="Fresh"><iframe src="/product" width="240" height="70"></iframe>
      <form action="/buy"><button onclick="this.textContent='Bought'">Cart</button><input type="hidden" value="private-test-value"></form>
      <script>
      const root = document.querySelector('#host').attachShadow({mode:'open'});
      root.innerHTML = '<p>Harvest</p>';
      const sheet = new CSSStyleSheet();sheet.replaceSync('p {color: teal;}');root.adoptedStyleSheets=[sheet];
      </script></body></html>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const viewports = [360, 640].map(width => ({ width, height: 400, deviceScaleFactor: 1, name: `vp${width}` }));
  const manifest = await captureSite({ url: `http://127.0.0.1:${addr.port}`, outDir: dir, viewports, allowLocal: true,
    rightsMode: 'owner', maxRoutes: 1, maxSafeClicks: 0, runStaticDiscovery: false, staticExport: true }).finally(async () => {
      const done = once(server, 'close'); server.close(); server.closeAllConnections(); await done;
    });
  const pack = await buildRebuildPack(dir);
  assert.match(await readFile(pack.briefPath, 'utf8'), /staticByViewport/);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const route = manifest.routes[0]!;
  for (const vp of viewports) {
    const file = route.rebuildPack.staticByViewport?.[vp.name];
    assert.ok(file);
    assert.deepEqual(file.warnings, []);
    const path = join(dir, file.path);
    const html = await readFile(path, 'utf8');
    assert.match(html, /<template shadowrootmode="open">/);
    assert.match(html, /<p>Harvest<\/p>/);
    assert.doesNotMatch(html, /<script|onclick=|private-test-value|\/buy|\/store\.css/i);
    const page = await browser.newPage({ viewport: vp, offline: true });
    const requests: string[] = [];
    page.on('request', req => { if (/^https?:/.test(req.url())) requests.push(req.url()); });
    await page.goto(pathToFileURL(path).href);
    assert.equal(await page.frameLocator('iframe').locator('strong').innerText({ timeout: 2000 }), 'Pears');
    assert.equal(await page.locator('#host p').evaluate(el => getComputedStyle(el).color), 'rgb(0, 128, 128)');
    assert.equal(await page.locator('img').evaluate(el => (el as HTMLImageElement).naturalWidth), 32);
    const baseline = await readFile(join(dir, route.screenshots[`${vp.name}_above`]!));
    const diff = comparePngBuffers(baseline, await page.screenshot());
    t.diagnostic(`${vp.name}: ${diff.mismatchRatio * 100}% mismatch, SSIM ${diff.ssimScore}`);
    // Sandboxed srcdoc text can rasterize differently from an HTTP frame.
    assert.ok(diff.dimensionsMatch && diff.mismatchRatio < 0.001 && diff.ssimScore > 0.995 && (diff.maxPatchMismatch ?? 1) < 0.03);
    assert.deepEqual(requests, []);
    await page.close();
  }
});
