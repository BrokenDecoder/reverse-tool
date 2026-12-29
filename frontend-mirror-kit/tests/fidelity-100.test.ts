import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { captureSite } from '../src/capture.ts';
import { startReplayServer, type RunningServer } from '../src/replay-server.ts';
import type { Manifest, VerificationReport } from '../src/types.ts';
import { verifyMirrorOrRebuild } from '../src/verify.ts';

const profiles = [
  [320, 520, 1], [375, 640, 2], [430, 700, 1], [600, 450, 1], [767, 540, 1],
  [768, 540, 1], [820, 620, 1], [1024, 600, 1], [1280, 720, 1], [1440, 810, 1],
].map(([width, height, dpr], i) => ({
  name: `profile-${i}`, width: width!, height: height!, deviceScaleFactor: dpr!,
  isMobile: i < 3, hasTouch: i < 7, locale: i % 2 ? 'fr-FR' : 'en-US',
  colorScheme: i % 3 ? 'light' as const : 'dark' as const,
  reducedMotion: i % 2 ? 'reduce' as const : 'no-preference' as const,
}));

const fixture = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
body{margin:0;font:16px Arial;--mode:day;--motion:normal}
@media(prefers-color-scheme:dark){body{background:#172031;color:white;--mode:night}}
@media(prefers-reduced-motion:reduce){body{--motion:reduced}}
main{display:grid;grid-template-columns:1fr 1fr;min-height:105vh;align-content:start}
@media(max-width:767px){main{grid-template-columns:1fr}}
#icon{width:44px;height:44px;background:teal}button{height:44px}#panel{height:140px;background:navy;color:white}
footer{height:96px;background:orange;color:black}
</style><main><h1>Shop</h1><div id="icon" role="img" aria-label="In stock"></div>
<span id="amount">$25</span><span id="variant"></span>
<button aria-expanded="false" aria-controls="panel">Details</button><div id="panel" hidden></div></main>
<footer>Returns</footer><script>
const button=document.querySelector('button'), panel=document.querySelector('#panel');
const compact=innerWidth<768;
fetch('/lang').then(r=>r.json()).then(data=>document.querySelector('#variant').textContent=data.label);
button.onclick=async()=>{
  button.setAttribute('aria-expanded','true');
  panel.textContent=await (await fetch('/description-'+(compact?'compact':'wide'))).text();
  panel.hidden=false;
};
</script>`;

const cases = [
  ['unchanged', '', 'passed'],
  ['nonvisual class', 'document.body.className="new"', 'passed'],
  ['offline localized replay', '', 'passed'],
  ['price changed', 'document.querySelector("#amount").textContent="$26"', 'failed'],
  ['accessible name changed', 'document.querySelector("#icon").setAttribute("aria-label","Sold out")', 'failed'],
  ['small color patch', 'document.querySelector("#icon").style.background="orange"', 'failed'],
  ['expanded panel recolored', 'panel.style.background="red"', 'failed'],
  ['expanded text changed', 'const open=button.onclick;button.onclick=async()=>{await open();panel.textContent="Other"}', 'failed'],
  ['broken disclosure', 'button.onclick=null', 'failed'],
  ['footer removed', 'document.querySelector("footer").remove()', 'failed'],
] as const;

describe('100 rounds: responsive capture and verification', () => {
  let rootDir: string;
  let origin: string;
  let mutation = '';
  let manifest: Manifest;
  let replay: RunningServer;
  const server = createServer((req, res) => {
    if (req.url === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end(fixture + `<script>${mutation}</script>`);
    if (req.url === '/lang') {
      const label = req.headers['accept-language']?.startsWith('fr') ? 'Bleu' : 'Blue';
      return res.writeHead(200, { 'content-type': 'application/json', vary: 'Accept-Language' }).end(JSON.stringify({label}));
    }
    if (req.url?.startsWith('/description-')) return res.writeHead(200, { 'content-type': 'text/plain' }).end(req.url);
    res.writeHead(404).end();
  });
  before(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'fidelity-100-'));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    origin = `http://127.0.0.1:${addr.port}`;
    manifest = await captureSite({ url: origin, outDir: rootDir, viewports: profiles, maxRoutes: 1,
      maxSafeClicks: 1, maxScrollSteps: 0, allowLocal: true, runStaticDiscovery: false });
    replay = await startReplayServer({ rootDir, port: 0 });
  });
  after(async () => {
    await replay?.close();
    server.close();
    if (rootDir) await rm(rootDir, { recursive: true, force: true });
  });
  for (const [name, script, expected] of cases) {
    describe(name, () => {
      let report: VerificationReport;
      before(async () => {
        mutation = script;
        report = await verifyMirrorOrRebuild({ rootDir, candidateOrigin: name.startsWith('offline') ? replay.url : origin,
          reloads: 1, verifyInteractions: true });
      });
      for (const vp of profiles) {
        it(`${vp.width} CSS pixels`, async () => {
          const result = report.results.find(r => r.viewport.endsWith(':' + vp.name))!;
          const attempt = result.attempts[0]!;
          assert.equal(result.status, expected, attempt.failures.join('; ') || 'missed regression');
          assert.ok(attempt.images.above && attempt.images.full);
          assert.equal(result.externalRequestsBlocked.length, 0);
          assert.equal(result.consoleErrors.length, 0);
          assert.equal(attempt.interactionsChecked, 1);
          assert.equal(attempt.interactionImages?.length, 1);
          const reasons = attempt.failures.join('; ');
          if (name === 'price changed' || name === 'accessible name changed') assert.match(reasons, /Accessibility tree changed/);
          if (name === 'small color patch') assert.match(reasons, /above: local mismatch/);
          if (name === 'expanded panel recolored') {
            assert.equal(attempt.images.full.mismatchRatio, 0);
            assert.match(reasons, /After Details: local mismatch/);
            assert.match(result.diffImagePath ?? '', /state0\.png$/);
          }
          if (name === 'expanded text changed' || name === 'broken disclosure') assert.match(reasons, /Interaction mismatch: Details/);
          if (name === 'footer removed') assert.match(reasons, /Missing footer/);
          if (expected === 'passed') {
            assert.equal(report.overallStatus, 'passed', JSON.stringify(report.captureIssues));
            assert.equal(result.pixelMismatchRatio, 0);
          }
          if (name.startsWith('offline')) {
            const record = manifest.assets.find(a => a.url.endsWith('/lang') && a.observedIn?.includes(vp.name));
            assert.ok(record);
            const json = JSON.parse(await readFile(join(rootDir, record.blobPath), 'utf8'));
            assert.equal(json.label, vp.locale === 'fr-FR' ? 'Bleu' : 'Blue');
            const expectedUrl = vp.width < 768 ? '/description-compact' : '/description-wide';
            assert.ok(manifest.assets.some(a => a.url.endsWith(expectedUrl) && a.observedIn?.includes(vp.name)));
          }
        });
      }
    });
  }
});
