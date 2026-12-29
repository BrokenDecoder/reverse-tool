import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, after, describe, it } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
import { captureSite } from '../src/capture.ts';
import { BlobStore } from '../src/blob-store.ts';
import { compilePage, Components } from '../src/reconstruct-jsx.ts';
import { Resources } from '../src/reconstruct-resources.ts';
import { reconstruct } from '../src/reconstruct.ts';
import { preview } from '../src/project-tools.ts';
import type { EmbeddedEvidence } from '../src/embedded.ts';

const home = `<!doctype html><style>x-card {display:block}</style><main>
<x-card>Light only</x-card><x-card id="featured" style="background:linen"><b slot="label">In season</b></x-card>
<iframe title="Offer" width="340" height="100" src="/offers/item?year=1"></iframe>
<iframe title="Inline" height="50" srcdoc="<!doctype html><strong>Small print</strong>"></iframe>
<div id="plain">Plain host</div></main>
<script>
const root = document.querySelector('#featured').attachShadow({mode:'open'});
root.innerHTML = '<slot name="label"></slot><x-badge></x-badge>';
const sheet = new CSSStyleSheet(); sheet.replaceSync('::slotted(b){color:teal}');root.adoptedStyleSheets = [sheet];
root.querySelector('x-badge').attachShadow({mode:'open'}).innerHTML = '<style>em{color:purple}</style><em>Orchard</em>';
document.querySelector('#plain').attachShadow({mode:'open'}).innerHTML = '<slot></slot>';
</script>`;
const frame = `<!doctype html><html lang="fr"><head><base href="/other/"><link rel="stylesheet" href="item.css"></head>
<body class="offer"><x-price></x-price><script>document.querySelector('x-price').attachShadow({mode:'open'}).innerHTML =
'<button onclick="window.frameMarker=true" aria-label="Price">Six</button>';</script></body></html>`;

describe('React reconstruction of accessible embedded content', () => {
  let dir: string, browser: Browser, page: Page, app: Awaited<ReturnType<typeof preview>>;
  let evidence: EmbeddedEvidence, result: Awaited<ReturnType<typeof reconstruct>>;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kit-react-embedded-'));
    const site = createServer((req, res) => {
      if (req.url === '/other/item.css') return res.writeHead(200, { 'content-type': 'text/css' }).end('.offer{margin:3px;background:ivory}');
      if (req.url !== '/' && req.url !== '/offers/item?year=1') return res.writeHead(404).end();
      res.writeHead(200, { 'content-type': 'text/html' }).end(req.url === '/' ? home : frame);
    });
    site.listen(0, '127.0.0.1');
    await once(site, 'listening');
    const addr = site.address();
    assert.ok(addr && typeof addr === 'object');
    const m = await captureSite({ url: `http://127.0.0.1:${addr.port}`, outDir: dir, rightsMode: 'owner',
      viewports: [{ name: 'tablet', width: 800, height: 480, deviceScaleFactor: 1 }], maxSafeClicks: 0,
      allowLocal: true, maxRoutes: 1, maxScrollSteps: 0, runStaticDiscovery: false }).finally(() => { site.close(); site.closeAllConnections(); });
    evidence = JSON.parse(await readFile(join(dir, m.routes[0]!.rebuildPack.embeddedByViewport!.tablet!), 'utf8'));
    result = await reconstruct({ rootDir: dir, outDir: join(dir, 'app'), verify: true, reloads: 1 });
    app = await preview(result.outDir);
    browser = await chromium.launch();
    page = await browser.newPage();
    page.setDefaultTimeout(2500);
    await page.goto(app.url);
  });
  after(async () => {
    await browser?.close(); await app?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });
  it('41. records host addresses within each parent tree', () => {
    assert.deepEqual(evidence.roots[0]?.hostPath, [0, 1, 0, 1]);
    assert.deepEqual(evidence.roots[4]?.hostPath, [1]);
  });
  it('42. distinguishes repeated host tags and preserves inline host styles', async () => {
    assert.equal(await page.locator('x-card').first().evaluate(el => el.shadowRoot), null);
    assert.equal(await page.locator('#featured').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(250, 240, 230)');
  });
  it('43. projects named slots and adopted stylesheets', async () => {
    assert.deepEqual(await page.locator('b').evaluate(el => [el.assignedSlot?.name, getComputedStyle(el).color]), ['label', 'rgb(0, 128, 128)']);
  });
  it('44. renders nested shadow roots with scoped styles', async () => {
    assert.equal(await page.locator('x-badge em').evaluate(el => getComputedStyle(el).color), 'rgb(128, 0, 128)');
  });
  it('45. supports a shadow root on a standard HTML host', async () => {
    assert.equal(await page.locator('#plain').evaluate(el => (el.firstChild as Text).assignedSlot?.localName), 'slot');
  });
  it('46. recreates a same-origin frame at its captured path and query', async () => {
    assert.ok(page.frames().some(f => f.url() === app.url + '/offers/item?year=1'));
    assert.equal((await fetch(app.url + '/offers/item?year=1')).status, 404);
  });
  it('47. resolves frame CSS against the frame base and restores document attributes', async () => {
    assert.deepEqual(await page.frameLocator('[title=Offer]').locator('body').evaluate(el => [el.ownerDocument.documentElement.lang,
      el.className, getComputedStyle(el).backgroundColor]), ['fr', 'offer', 'rgb(255, 255, 240)']);
  });
  it('48. generates editable scoped components inside script-disabled frames', async () => {
    const button = page.frameLocator('[title=Offer]').getByRole('button', {name:'Price'});
    assert.equal(await button.innerText(), 'Six');
    assert.equal(await page.locator('[title=Offer]').getAttribute('sandbox'), 'allow-same-origin');
    const folder = join(result.outDir, 'src/components');
    const code = (await Promise.all((await readdir(folder)).map(name => readFile(join(folder, name), 'utf8')))).join('\n');
    assert.match(code, /<button[^>]*>\s*Six/);
    assert.doesNotMatch(code, /frameMarker|<script|dangerouslySetInnerHTML/);
  });
  it('49. replaces raw srcdoc with generated JSX content', async () => {
    assert.equal(await page.frameLocator('[title=Inline]').locator('strong').innerText(), 'Small print');
    assert.doesNotMatch(await page.locator('[title=Inline]').getAttribute('srcdoc') ?? '', /Small print/);
  });
  it('50. verifies pixels, layout, semantics and embedded trees with the source offline', () => {
    assert.equal(result.report?.overallStatus, 'passed', JSON.stringify(result.report?.results[0]?.attempts[0]?.failures));
    assert.deepEqual(result.warnings, []);
  });
  it('omits stale, truncated and legacy embedded records without using raw frame markup', async () => {
    const [shadow, frame, inline] = evidence.roots;
    const stale = { ...evidence, roots: [
      { ...shadow!, hostId: 'changed' }, { ...frame!, truncated: true }, { ...inline!, hostPath: [] },
    ] };
    const components = new Components();
    const resources = new Resources([], 'tablet', new BlobStore(dir));
    await compilePage({ source: home, url: 'https://example.test/', paths: ['/'], resources, components,
      bindings: new Map(), hoverLabels: new Set(), embedded: stale });
    assert.match([...resources.warnings].join(' '), /Recapture/);
    assert.equal(components.framePaths.size, 0);
    assert.doesNotMatch([...components.files.values()].join('\n'), /<Frame|Small print|ShadowContent|frameMarker/);
  });
});
