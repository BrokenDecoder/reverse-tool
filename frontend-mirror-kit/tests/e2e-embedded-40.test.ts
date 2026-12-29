import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { captureSite } from '../src/capture.ts';
import { startReplayServer, type RunningServer } from '../src/replay-server.ts';
import type { Manifest, VerificationReport } from '../src/types.ts';
import { verifyMirrorOrRebuild } from '../src/verify.ts';

const profiles = [320, 390, 600, 768, 1024].map((width, i) => ({
  name: `screen-${width}`, width, height: 450, deviceScaleFactor: i === 1 ? 2 : 1,
  hasTouch: i < 3, isMobile: i < 2, colorScheme: i % 2 ? 'dark' as const : 'light' as const,
  locale: i % 2 ? 'ar-EG' : 'en-US',
}));

const home = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<product-list></product-list><iframe src="/parts/offer" title="Offer" width="260" height="80"></iframe>
<script>
const list = document.querySelector('product-list').attachShadow({mode:'open'});
list.innerHTML = '<product-card></product-card>';
const card = list.querySelector('product-card').attachShadow({mode:'open'});
card.innerHTML = '<a href="/catalog" aria-label="Catalog">Browse</a>' +
  '<div id="shelf" style="display:flex;width:240px;height:90px;overflow:auto;scroll-snap-type:x mandatory">' +
  '<div style="flex:none;width:240px;scroll-snap-align:start">First</div>' +
  '<div style="flex:none;width:240px;scroll-snap-align:start;background:teal">Second</div></div>';
const shelf = card.querySelector('#shelf');
if (navigator.language.startsWith('ar')) shelf.dir = 'rtl';
</script>`;
const frame = `<!doctype html><style>body{margin:0}</style><a href="details">Terms</a>
<offer-tag></offer-tag><script>
document.querySelector('offer-tag').attachShadow({mode:'open'}).innerHTML='<button aria-label="Apply discount">Apply</button>';
</script>`;

const cases = [
  ['offline replay', ''], ['unchanged', ''], ['nonvisual class', ''],
  ['shadow link', 'Shadow root 2: links changed'], ['frame link', 'Frame 1: links changed'],
  ['nested label', 'Shadow root 3: controls changed'], ['slide color', 'pixel mismatch'],
  ['carousel disabled', 'Panel count changed'],
] as const;

async function serve() {
  let scenario = '';
  const server = createServer((req, res) => {
    let html: string;
    if (req.url === '/') {
      html = home;
      if (scenario === 'nonvisual class') html = html.replace('<product-list>', '<product-list class="rebuilt">');
      if (scenario === 'shadow link') html = html.replace('/catalog', '/wrong');
      if (scenario === 'slide color') html = html.replace('teal', 'tomato');
      if (scenario === 'carousel disabled') html = html.replace('overflow:auto', 'overflow:hidden');
    } else if (req.url === '/parts/offer') {
      html = frame;
      if (scenario === 'frame link') html = html.replace('href="details"', 'href="wrong"');
      if (scenario === 'nested label') html = html.replace('Apply discount', 'Remove discount');
    } else return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end(html);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return { url: `http://127.0.0.1:${addr.port}`, set(value: string) { scenario = value; },
    async close() { const done = once(server, 'close'); server.close(); server.closeAllConnections(); await done; } };
}

describe('40 rounds: embedded documents and horizontal shelves', () => {
  let dir: string;
  let manifest: Manifest;
  let replay: RunningServer;
  let candidate: Awaited<ReturnType<typeof serve>>;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kit-embedded-'));
    const source = await serve();
    manifest = await captureSite({ url: source.url, outDir: dir, viewports: profiles, allowLocal: true,
      maxSafeClicks: 0, maxRoutes: 1, maxPanelSteps: 3, runStaticDiscovery: false }).finally(source.close);
    replay = await startReplayServer({ rootDir: dir, port: 0 });
    candidate = await serve();
  });
  after(async () => {
    await candidate?.close();
    await replay?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });
  for (const [name, reason] of cases) {
    describe(name, () => {
      let report: VerificationReport;
      before(async () => {
        candidate.set(name);
        const candidateOrigin = name === 'offline replay' ? replay.url : candidate.url;
        report = await verifyMirrorOrRebuild({ rootDir: dir, candidateOrigin, reloads: 1 });
      });
      for (const profile of profiles) {
        it(profile.name, async () => {
          const r = report.results.find(row => row.viewport === `home:${profile.name}`)!;
          const attempt = r.attempts[0]!;
          assert.deepEqual(r.externalRequestsBlocked, []);
          assert.deepEqual(r.consoleErrors, []);
          // Changing overflow also changes a few pixels of mobile text rendering.
          const tolerance = name === 'carousel disabled' && profile.isMobile ? 0.001 : 0;
          for (const image of [attempt.images.above, attempt.images.full]) {
            assert.ok(image && image.mismatchRatio <= tolerance, attempt.failures.join('; '));
          }
          assert.ok(!attempt.failures.some(f => /^(above|full):/.test(f)));
          if (reason) {
            assert.equal(r.status, 'failed');
            assert.ok(attempt.failures.some(f => f.includes(reason)), attempt.failures.join('; '));
            if (name === 'slide color') assert.ok(attempt.panelImages?.[0]?.diffPath);
          } else {
            assert.equal(r.status, 'passed', attempt.failures.join('; '));
            assert.equal(report.overallStatus, 'passed', JSON.stringify(report.captureIssues));
            assert.equal(r.pixelMismatchRatio, 0);
            assert.equal(attempt.panelImages?.length, 1);
            const pack = manifest.routes[0]!.rebuildPack;
            const panels = JSON.parse(await readFile(join(dir, pack.panelsByViewport![profile.name]!), 'utf8'));
            assert.equal(panels.samples[0].left, profile.locale === 'ar-EG' ? -240 : 240);
            assert.equal(panels.unfinished, 0);
            const evidence = JSON.parse(await readFile(join(dir, pack.embeddedByViewport![profile.name]!), 'utf8'));
            assert.equal(evidence.roots.length, 4);
            assert.match(JSON.stringify(evidence), /Apply discount/);
            assert.match(JSON.stringify(evidence), /\/parts\/details/);
            assert.equal(manifest.coverage?.routeLimitReached, true);
          }
        });
      }
    });
  }
});
