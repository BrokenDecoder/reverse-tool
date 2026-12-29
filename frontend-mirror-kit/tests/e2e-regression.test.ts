import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { captureSite } from '../src/capture.ts';
import { startReplayServer } from '../src/replay-server.ts';
import type { Manifest, VerificationReport } from '../src/types.ts';
import { verifyMirrorOrRebuild } from '../src/verify.ts';

const viewports = [
  { name: 'desktop', width: 640, height: 400, deviceScaleFactor: 1 },
  { name: 'mobile', width: 360, height: 480, deviceScaleFactor: 1, isMobile: true, hasTouch: true },
];
const html = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{margin:0}main{height:600px}footer{height:500px;background:navy;color:white}</style>
<main id="content">Sample<button id="one" role="tab" onclick="this.setAttribute('aria-selected','true')">One</button><button id="two">Two</button>
<details><summary>More</summary>More content</details></main>
<footer>Footer</footer><script>
if (innerWidth < 500) fetch('/phone-only.json');
</script>`;

describe('capture and verification regressions', () => {
  let dir: string;
  let origin: string;
  let manifest: Manifest;
  let render = () => html;
  const server = createServer((req, res) => {
    if (req.url === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end(render());
    if (req.url === '/phone-only.json') return res.writeHead(200, { 'content-type': 'application/json' }).end('{"phone":true}');
    res.writeHead(404).end();
  });
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mirror-regress-'));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    origin = `http://127.0.0.1:${addr.port}`;
    manifest = await captureSite({ url: origin, outDir: dir, viewports, maxRoutes: 1,
      allowLocal: true, runStaticDiscovery: false, maxSafeClicks: 2, maxScrollSteps: 0 });
  });
  after(async () => {
    server.closeAllConnections();
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  it('records a mobile-only response and its fixture without static discovery', async () => {
    const asset = manifest.assets.find(a => a.url.endsWith('/phone-only.json'));
    assert.ok(asset);
    assert.equal(manifest.apiMocks.find(m => m.url === asset.url)?.sha256, asset.sha256);
    assert.equal(await readFile(join(dir, asset.blobPath), 'utf8'), '{"phone":true}');
  });
  it('claims neither owner verification nor successful robots reading without evidence', () => {
    assert.equal(manifest.rights.ownerTokenVerified, false);
    assert.equal(manifest.rights.mode, 'study');
    assert.equal(manifest.rights.robotsTxtChecked, false);
  });
  it('replays the full capture and its mobile data offline', async () => {
    const replay = await startReplayServer({ rootDir: dir, port: 0 });
    try {
      const result = await verifyMirrorOrRebuild({ rootDir: dir, candidateOrigin: replay.url, reloads: 1 });
      assert.equal(result.overallStatus, 'passed', JSON.stringify(result));
    } finally {
      await replay.close();
    }
  });

  const scenarios: [string, string, VerificationReport['overallStatus'], number?][] = [
    ['unchanged page', '', 'passed'],
    ['missing footer', 'document.querySelector("footer").remove()', 'failed'],
    ['footer recolored below fold', 'document.querySelector("footer").style.background="red"', 'failed'],
    ['one pixel shorter', 'document.querySelector("footer").style.height="499px"', 'failed'],
    ['one pixel taller', 'document.querySelector("footer").style.height="501px"', 'failed'],
    ['footer loses semantic tag', 'document.querySelector("footer").outerHTML=`<div style="background:navy;color:white;height:500px">Footer</div>`', 'failed'],
    ['extra landmark', 'document.body.insertAdjacentHTML("beforeend",`<nav style="position:absolute;top:0;width:1px;height:1px"></nav>`)', 'failed'],
    ['hidden new landmark', 'document.body.insertAdjacentHTML("beforeend",`<nav hidden></nav>`)', 'passed'],
    ['missing button', 'document.getElementById("two").remove()', 'failed'],
    ['button identity changed', 'document.getElementById("one").id="other"', 'failed'],
    ['button shifted 9px', 'document.getElementById("two").style.transform="translateX(9px)"', 'failed'],
    ['button shifted 2px', 'document.getElementById("two").style.transform="translateX(2px)"', 'passed'],
    ['horizontal overflow', 'document.body.style.width="120vw"', 'failed'],
    ['changed hero', 'document.querySelector("main").style.background="black"', 'failed'],
    ['console error', 'console.error("regression")', 'failed'],
    ['console warning', 'console.warn("info")', 'passed'],
    ['uncaught exception', 'throw Error("fixture error")', 'failed'],
    ['missing request', 'fetch("/unavailable.json")', 'failed'],
    ['cross-origin HTTP', 'fetch("http://127.0.0.1:1/outside").catch(()=>{})', 'failed'],
    ['cross-origin WebSocket', 'new WebSocket("ws://127.0.0.1:9/socket")', 'failed'],
    ['first load missing footer', 'document.querySelector("footer").remove()', 'flaky', 1],
    ['middle load exception', 'throw Error("transient")', 'flaky', 2],
    ['last load exception', 'throw Error("transient")', 'flaky', 3],
    ['last load missing footer', 'document.querySelector("footer").remove()', 'flaky', 3],
    ['first load external request', 'fetch("http://127.0.0.1:41111/outside").catch(()=>{})', 'failed', 1],
    ['middle load missing footer', 'document.querySelector("footer").remove()', 'flaky', 2],
    ['middle load color change', 'document.querySelector("footer").style.background="black"', 'flaky', 2],
    ['last load overflow', 'document.body.style.width="110vw"', 'flaky', 3],
    ['first load console error', 'console.error("oops")', 'flaky', 1],
    ['middle load request error', 'fetch("/missing")', 'flaky', 2],
    ['first load landmark moved', 'document.querySelector("main").style.transform="translateY(10px)"', 'flaky', 1],
    ['middle load WebSocket', 'new WebSocket("ws://127.0.0.1:9/socket")', 'failed', 2],
    ['last load external request', 'fetch("http://127.0.0.1:41111/outside").catch(()=>{})', 'failed', 3],
    ['hidden leading landmark', 'document.body.insertAdjacentHTML("afterbegin",`<header hidden></header>`)', 'passed'],
    ['extra header at top', 'document.body.insertAdjacentHTML("afterbegin",`<header style="height:1px"></header>`)', 'failed'],
    ['landmark role change', 'document.getElementById("content").setAttribute("role","banner")', 'failed'],
    ['invisible content replaced', 'document.body.insertAdjacentHTML("beforeend",`<div hidden>Updated</div>`)', 'passed'],
    ['same visual class change', 'document.querySelector("main").className="new-name"', 'passed'],
    ['same visual title change', 'document.title="Updated"', 'passed'],
    ['minor color noise', 'document.body.style.background="#fefefe"', 'passed'],
    ['small vertical shift', 'document.getElementById("two").style.transform="translateY(1px)"', 'passed'],
    ['large vertical shift', 'document.getElementById("two").style.transform="translateY(12px)"', 'failed'],
    ['missing main landmark', 'document.querySelector("main").removeAttribute("id")', 'failed'],
    ['extra whitespace below fold', 'document.body.style.paddingBottom="30px"', 'failed'],
    ['short main and taller footer', 'document.querySelector("main").style.height="500px"; document.querySelector("footer").style.height="600px"', 'failed'],
    ['unchanged after interactions', '', 'passed'],
    ['broken tab action', 'document.getElementById("one").onclick=null', 'failed'],
    ['broken summary action', 'document.querySelector("summary").onclick=e=>e.preventDefault()', 'failed'],
    ['accessible label on click', 'document.getElementById("one").addEventListener("click",()=>document.getElementById("two").setAttribute("aria-label","Changed"))', 'failed'],
    ['unexpected tab text change', 'document.getElementById("one").addEventListener("click",()=>document.getElementById("two").textContent="Changed")', 'failed'],
    ['error on click', 'document.getElementById("one").addEventListener("click",()=>{throw Error("click failed")})', 'failed'],
  ];
  for (const [name, script, expected, onlyLoad] of scenarios) {
    it(name, async () => {
      let count = 0;
      const reloads = onlyLoad ? 3 : 1;
      render = () => !onlyLoad || count++ % reloads + 1 === onlyLoad ? `${html}<script>${script}</script>` : html;
      const verifyInteractions = /after interactions|action|tab text|on click/.test(name);
      const result = await verifyMirrorOrRebuild({ rootDir: dir, candidateOrigin: origin, reloads, verifyInteractions });
      assert.equal(result.results.length, viewports.length);
      for (const r of result.results) {
        assert.equal(r.status, expected, JSON.stringify(r));
        if (name === 'accessible label on click') assert.match(r.attempts[0]!.failures.join('; '), /After .*: accessibility tree changed/);
        if (verifyInteractions) assert.equal(r.attempts[0]?.interactionsChecked, 2);
        if (expected === 'flaky') assert.equal(r.reloadsPassed, 2);
        if (name.includes('cross-origin') || name.includes('external')) assert.ok(r.externalRequestsBlocked.length);
        if (name === 'missing footer') assert.ok(r.shiftedBoxes.some(s => /missing.*footer/i.test(s)));
      }
      assert.equal(result.overallStatus, expected);
    });
  }
});
