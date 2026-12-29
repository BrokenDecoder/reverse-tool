import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { chromium } from 'playwright';
import { captureLayoutBoxes, captureSite, performSafeInteractions } from '../src/capture.ts';
import { startReplayServer } from '../src/replay-server.ts';
import type { InteractionRecord } from '../src/types.ts';
import { verifyMirrorOrRebuild } from '../src/verify.ts';
import { compareLayoutBoxes } from '../src/visual.ts';

it('measures finished motion and reports which dimension changed even for identical pixels', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`<style>@keyframes enter { from {transform: translateY(100px)} to {transform: none} }
    h2{margin:0;width:343px;animation:enter 40s both}</style><h2>Platform</h2>`);
  const boxes = await captureLayoutBoxes(page);
  assert.equal(boxes[0]?.y, 8);
  await page.addStyleTag({ content: 'h2 { width:287px }' });
  const comparison = compareLayoutBoxes(boxes, await captureLayoutBoxes(page), 8);
  assert.match(comparison.shifted[0]!, /Platform.*width.*343.*287/);
});

it('repeats a touch swipe and a carousel slider key, and rejects changed action records', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ hasTouch: true, viewport: { width: 400, height: 400 } });
  const content = `<section aria-roledescription="carousel" aria-label="Photos" style="width:320px;overflow:auto">
    <div style="width:960px;height:120px">Gallery</div></section>
    <section aria-roledescription="carousel"><div role="slider" tabindex="0" aria-label="Slide"
      onkeydown="this.textContent=event.key">Slide</div></section>`;
  const run = (expected?: InteractionRecord[]) => performSafeInteractions(page, 2, () => 0, () => [], expected, undefined, true);
  await page.setContent(content);
  const actions = await run();
  assert.deepEqual(actions.map(a => a.action), ['swipe', 'arrow']);
  assert.ok(await page.locator('section').first().evaluate(el => el.scrollLeft > 0));
  assert.deepEqual(actions[1]!.stateDiff?.addedText, ['ArrowRight']);
  await page.setContent(content);
  assert.deepEqual(await run([{ ...actions[0]!, action: 'tap' }]), []);
  assert.deepEqual(await run(actions), actions);
  assert.ok(await page.locator('section').first().evaluate(el => el.scrollLeft > 0));
});

const html = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
<style>#hint{display:none;position:absolute;top:48px}#help:hover+#hint{display:block}button{min-width:44px;min-height:32px}</style>
<nav><button id="help" aria-describedby="hint">Help</button><span role="tooltip" id="hint">Guidance</span>
<button aria-haspopup="menu" id="menu" aria-label="Products"></button></nav><main></main>
<form><button aria-expanded="false">Form</button></form><button aria-label="Delete account" aria-haspopup="dialog">Icon</button>
<button aria-expanded="false" disabled>Disabled</button>
<dialog><button aria-label="Close" onclick="this.parentNode.close()">×</button></dialog>
<script>
const main=document.querySelector('main');
document.querySelector('#menu').onclick=e=>{
  main.innerHTML='<div role="menu"><button role="tab">Gallery</button></div><output></output>';
  main.querySelector('output').textContent=e.pointerType;
  main.querySelector('button').onclick=()=>{
    main.innerHTML='<section aria-roledescription="carousel"><button aria-label="Next slide">›</button></section>';
    main.querySelector('button').onclick=async()=>{
      main.innerHTML=await (await fetch('/slide')).text();
      main.querySelector('button').onclick=()=>document.querySelector('dialog').showModal();
    };
  };
};
</script>`;

it('replays hover, tap, new tabs, delayed slides and modal controls across three offline loads', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'mirror-actions-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const source = createServer((req, res) => {
    if (req.url === '/slide') return setTimeout(() => res.writeHead(200, { 'content-type': 'text/plain' })
      .end('<button aria-haspopup="dialog">View slide</button>'), 420);
    if (req.url === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end(html);
    res.writeHead(404).end();
  });
  source.listen(0, '127.0.0.1');
  await once(source, 'listening');
  const addr = source.address();
  assert.ok(addr && typeof addr !== 'string');
  const manifest = await captureSite({ url: `http://127.0.0.1:${addr.port}`, outDir: rootDir, allowLocal: true,
    maxRoutes: 1, maxSafeClicks: 8, maxScrollSteps: 0, runStaticDiscovery: false, exploreInteractions: true,
    viewports: [{ name: 'desktop', width: 720, height: 420, deviceScaleFactor: 1 },
      { name: 'phone', width: 375, height: 520, deviceScaleFactor: 1, hasTouch: true, isMobile: true }],
  }).finally(() => { source.close(); source.closeAllConnections(); });
  const route = manifest.routes[0]!;
  for (const name of ['desktop', 'phone']) {
    const records: InteractionRecord[] = JSON.parse(await readFile(join(rootDir, route.rebuildPack.interactionsByViewport![name]!), 'utf8'));
    const labels = ['Products', 'Gallery', 'Next slide', 'View slide', 'Close'];
    const desktop = name === 'desktop';
    if (desktop) labels.unshift('Help');
    assert.deepEqual(records.map(x => x.label), labels);
    assert.deepEqual(records.map(x => x.action), labels.map(x => x === 'Help' ? 'hover' : desktop ? 'click' : 'tap'));
    assert.ok(records.find(x => x.label === 'Products')!.stateDiff?.addedText.join('').includes(desktop ? 'mouse' : 'touch'));
    assert.ok(records.find(x => x.label === 'Next slide')!.triggeredUrls.some(u => u.endsWith('/slide')));
    assert.equal(records.at(-1)?.stateDiff?.openDialogDelta, -1);
    assert.ok(records.every((x, i) => x.beforeScreenshot === (i ? records[i-1]!.screenshot : route.screenshots[`${name}_full`])));
  }
  const replay = await startReplayServer({ rootDir, port: 0 });
  t.after(() => replay.close());
  const report = await verifyMirrorOrRebuild({ rootDir, candidateOrigin: replay.url, verifyInteractions: true, reloads: 3 });
  assert.equal(report.overallStatus, 'passed', JSON.stringify(report.results.map(x => x.attempts.map(a => a.failures))));
  for (const result of report.results) {
    assert.equal(result.reloadsPassed, 3);
    assert.ok(result.attempts.every(a => a.interactionImages?.length === (result.viewport.endsWith('phone') ? 5 : 6)));
  }
});
