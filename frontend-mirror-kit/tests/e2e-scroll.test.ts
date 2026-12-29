import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { chromium, errors } from 'playwright';
import { captureSite } from '../src/capture.ts';
import { buildRebuildPack } from '../src/pack.ts';
import { startReplayServer } from '../src/replay-server.ts';
import { capturePanelImage, sweepPanels, validatePanelBudget } from '../src/scroll.ts';
import type { Manifest } from '../src/types.ts';
import { verifyMirrorOrRebuild } from '../src/verify.ts';

const viewports = [
  { name: 'wide', width: 680, height: 460, deviceScaleFactor: 1 },
  { name: 'phone', width: 360, height: 500, deviceScaleFactor: 1, isMobile: true, hasTouch: true },
];
const listing = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
<style>section {height:120px; overflow-y:auto} #row {position:sticky;top:0;height:100px}</style>
<section id="virtual"><div style="height:390px"><div id="row">First</div></div></section>
<section id="feed"><div style="height:200px">News</div><div id="sentinel">End</div></section>
<section style="display:none"><div style="height:900px">Hidden</div></section>
<script>
const panel = document.getElementById('virtual');
const row = document.getElementById('row');
panel.onscroll = () => {
  const middle = panel.scrollTop === 180;
  row.innerHTML = middle ? '<a href="/middle">Second</a>' : panel.scrollTop ? 'Other' : 'First';
  row.style.backgroundColor = middle ? 'lightblue' : 'white';
};
const feed = document.getElementById('feed');
const observer = new IntersectionObserver(async entries => {
  if (!entries.some(e => e.isIntersecting)) return;
  observer.disconnect();
  const response = await fetch('/late.json');
  feed.insertAdjacentHTML('beforeend', '<div style="height:135px">' + (await response.json()).title + '</div>');
}, {root: feed});
observer.observe(document.getElementById('sentinel'));
</script>`;

async function start(html: string) {
  const site = createServer((req, res) => {
    if (req.url === '/late.json') {
      setTimeout(() => res.writeHead(200, { 'content-type': 'application/json' }).end('{"title":"Late report"}'), 550);
    } else if (req.url === '/' || req.url === '/middle') {
      res.writeHead(200, { 'content-type': 'text/html' }).end(req.url === '/' ? html : '<main>Details</main>');
    } else res.writeHead(404).end();
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  const addr = site.address();
  assert.ok(addr && typeof addr === 'object');
  return { url: `http://127.0.0.1:${addr.port}`, close: async () => {
    const closed = once(site, 'close');
    site.close();
    site.closeAllConnections();
    await closed;
  } };
}

it('detects a missing scroll-triggered reveal even when returning to the top hides it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kit-reveal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const html = `<!doctype html><style>body{height:1300px;margin:0}
    aside{position:fixed;inset:0;background:blue;opacity:0}
    .open{animation:reveal 5s forwards}@keyframes reveal{to{opacity:1}}</style>
    <aside></aside><script>onscroll=()=>document.querySelector('aside').classList.toggle('open',scrollY>200 && scrollY<500)</script>`;
  const site = await start(html);
  await captureSite({ url: site.url, outDir: dir, viewports: [viewports[0]!], maxScrollSteps: 3,
    allowLocal: true, maxPanelSteps: 0, exploreInteractions: true, runStaticDiscovery: false }).finally(site.close);
  const replay = await startReplayServer({ rootDir: dir, port: 0 });
  const verify = (candidateOrigin: string) => verifyMirrorOrRebuild({ rootDir: dir, candidateOrigin, reloads: 1 });
  const good = await verify(replay.url).finally(() => replay.close());
  assert.equal(good.overallStatus, 'passed', JSON.stringify(good.results[0]?.attempts[0]?.failures));
  const changed = await start(html.replace('scrollY>200', 'false'));
  const bad = await verify(changed.url).finally(changed.close);
  assert.equal(bad.overallStatus, 'failed');
  const attempt = bad.results[0]!.attempts[0]!;
  assert.equal(attempt.images.full?.mismatchRatio, 0);
  assert.match(attempt.failures.join(' '), /Scroll at 345px: pixel mismatch/);
  assert.equal(attempt.scrollImages?.length, 3);
});

describe('independent scroll panels', () => {
  let dir: string;
  let manifest: Manifest;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kit-panels-'));
    const site = await start(listing);
    manifest = await captureSite({ url: site.url, outDir: dir, viewports, allowLocal: true,
      maxRoutes: 2, maxSafeClicks: 0, runStaticDiscovery: false }).finally(site.close);
  });
  after(async () => rm(dir, { recursive: true, force: true }));

  it('discovers a transient link and loads delayed data in both profiles before restoring the initial view', async () => {
    assert.deepEqual(manifest.routes.map(r => new URL(r.url).pathname), ['/', '/middle']);
    assert.deepEqual(manifest.assets.find(a => a.url.endsWith('/late.json'))?.observedIn, ['wide', 'phone']);
    for (const vp of viewports) {
      const pack = manifest.routes[0]!.rebuildPack;
      const dom = await readFile(join(dir, pack.postJsDomByViewport![vp.name]!), 'utf8');
      assert.match(dom, /id="row"[^>]*>First<\/div>/);
      assert.match(dom, />Late report<\/div>/);
      const evidence = JSON.parse(await readFile(join(dir, pack.panelsByViewport![vp.name]!), 'utf8'));
      assert.equal(evidence.panelCount, 2);
      assert.equal(evidence.unfinished, 0);
      assert.equal(evidence.samples[1].top, 180);
      assert.equal(evidence.samples[1].text, 'Second');
      assert.match(evidence.samples.at(-1).text, /Late report/);
    }
    const pack = await buildRebuildPack(dir);
    assert.match(await readFile(pack.briefPath, 'utf8'), /panelsByViewport/);
  });

  it('replays panel samples with the original server stopped', async () => {
    const replay = await startReplayServer({ rootDir: dir, port: 0 });
    const result = await verifyMirrorOrRebuild({ rootDir: dir, candidateOrigin: replay.url, reloads: 1 }).finally(() => replay.close());
    assert.equal(result.overallStatus, 'passed', JSON.stringify(result.results.map(r => r.attempts[0]?.failures)));
    for (const r of result.results.filter(r => r.viewport.startsWith('home:'))) {
      assert.deepEqual(r.externalRequestsBlocked, []);
      assert.equal(r.pixelMismatchRatio, 0);
      assert.ok((r.attempts[0]?.panelImages?.length ?? 0) >= 6);
    }
  });

  for (const [name, html, reason] of [
    ['changed text', listing.replace('Second', 'SeconD'), /Panel 1.*text changed/],
    ['changed color', listing.replace('lightblue', 'tomato'), /Panel 1.*pixel mismatch/],
    ['lost scrolling', listing.replace('id="virtual"', 'id="virtual" style="overflow:hidden"'), /panel count/i],
  ] as const) {
    it(`rejects ${name} even when the top of the panel is identical`, async () => {
      const candidate = await start(html);
      const result = await verifyMirrorOrRebuild({ rootDir: dir, candidateOrigin: candidate.url, reloads: 1 }).finally(candidate.close);
      assert.equal(result.overallStatus, 'failed');
      for (const r of result.results.filter(r => r.viewport.startsWith('home:'))) {
        const attempt = r.attempts[0]!;
        assert.equal(attempt.images.above?.mismatchRatio, 0);
        assert.match(attempt.failures.join('\n'), reason);
        if (name === 'changed color') assert.ok(attempt.panelImages?.some(img => img.diffPath));
      }
    });
  }
});

it('bounds the total panel budget before browser work', () => {
  for (const value of [-1, 49, 2.5, NaN, Infinity]) assert.throws(() => validatePanelBudget(value), /maxPanelSteps/);
  assert.equal(validatePanelBudget(48), 48);
});

it('retries one panel screenshot timeout and reports persistent instability', async () => {
  let calls = 0;
  const png = Buffer.from('image');
  assert.equal(await capturePanelImage(async () => {
    if (++calls === 1) throw new errors.TimeoutError('unstable');
    return png;
  }), png);
  calls = 0;
  assert.equal(await capturePanelImage(async () => { calls++; throw new errors.TimeoutError('unstable'); }), undefined);
  assert.equal(calls, 2);
  await assert.rejects(capturePanelImage(async () => { throw new Error('page closed'); }), /page closed/);
});

it('reports untouched and partially sampled panels and restores nonzero offsets', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`<style>aside{height:100px;overflow:auto}</style>
    <aside><div style="height:400px">First</div></aside><aside><div style="height:400px">Second</div></aside>
    <script>document.querySelector('aside').scrollTop=50;</script>`);
  const top = () => page.locator('aside').first().evaluate(el => el.scrollTop);
  assert.deepEqual(await sweepPanels(page, 0, async () => assert.fail('disabled')), { panelCount: 2, unfinished: 2 });
  assert.equal(await top(), 50);
  const offsets: number[] = [];
  assert.deepEqual(await sweepPanels(page, 1, async sample => { offsets.push(sample.top); }), { panelCount: 2, unfinished: 2 });
  assert.deepEqual(offsets, [75]);
  assert.equal(await top(), 50);
  await assert.rejects(sweepPanels(page, 1, async () => { throw new Error('write failed'); }), /write failed/);
  assert.equal(await top(), 50);
});

it('reports a detached panel and continues sampling the next one', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`<style>aside{height:100px;overflow:auto}</style>
    <aside onscroll="this.remove()"><div style="height:155px">Temporary</div></aside>
    <aside><div style="height:155px">Remaining</div></aside>`);
  const words: string[] = [];
  assert.deepEqual(await sweepPanels(page, 3, async sample => { words.push(sample.text); }), { panelCount: 2, unfinished: 1 });
  assert.deepEqual(words, ['Remaining']);
});

it('keeps scrolling the document when a slow scroll-triggered request grows the page', async t => {
  const site = await start(`<!doctype html><main style="height:120vh">News</main><script>
    let n = 0;
    window.onscroll = async () => {
      if (scrollY < 1 || scrollY + innerHeight < document.documentElement.scrollHeight || n >= 2) return;
      if (++n === 1) await (await fetch('/late.json')).json();
      document.body.insertAdjacentHTML('beforeend', '<article style="height:70vh">Story ' + n + '</article>');
    };</script>`);
  const dir = await mkdtemp(join(tmpdir(), 'kit-slow-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const manifest = await captureSite({ url: site.url, outDir: dir, viewports: [viewports[0]!],
    allowLocal: true, maxRoutes: 1, runStaticDiscovery: false }).finally(site.close);
  assert.match(await readFile(join(dir, manifest.routes[0]!.postJsDomPath), 'utf8'), />Story 2<\/article>/);
});
