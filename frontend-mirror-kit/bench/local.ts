import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { captureSite } from '../src/capture.ts';
import { reconstruct } from '../src/reconstruct.ts';
import { preview } from '../src/project-tools.ts';
import { startReplayServer } from '../src/replay-server.ts';
import { verifyMirrorOrRebuild } from '../src/verify.ts';

const profiles = [
  { name: 'desktop', width: 960, height: 600, deviceScaleFactor: 1 },
  { name: 'phone', width: 390, height: 640, deviceScaleFactor: 1, hasTouch: true, isMobile: true },
];
const panel = '<section id="card">In stock</section>';
const painted = '#card { background:#15624c; color:white; padding:24px }';
const image = '<img width="180" height="96" alt="Bottle"';
const details = '<details><summary>Delivery</summary>Tomorrow</details>';
const disclosure = `<button aria-expanded="false" aria-controls="filters" onclick="filters.hidden=false;this.setAttribute('aria-expanded','true')">Filters</button><section id="filters" hidden>Available in blue</section>`;
const samples = {
  shop: `<h2>Trail bottle</h2>${image} src="/blue.png"><p>$24</p>${disclosure}${details}`,
  dashboard: `<section><h2>Tasks</h2><meter value="7" max="10"></meter><p id="stat"></p></section><script>fetch('/data').then(r=>r.json()).then(d=>stat.textContent=d.label)</script>${details}`,
  blob: `${image} id="photo"><script>fetch('/blue.png').then(r=>r.blob()).then(blob=>photo.src=URL.createObjectURL(blob))</script>`,
  lazy: `<div style="height:720px">More below</div>${image} src="/blue.png" loading="lazy">`,
  picture: `<picture><source media="(max-width:500px)" srcset="/gold.png">${image} src="/blue.png"></picture>`,
  custom: `${panel}<style>section{--cover:url(/blue.png);background:var(--cover);height:96px}</style>`,
  delayed: `<h2 id="stat">Waiting</h2><script>fetch('/data').then(r=>r.json()).then(d=>stat.textContent=d.label)</script>`,
  adopted: `${panel}<script>const s=new CSSStyleSheet();s.replaceSync('${painted}');document.adoptedStyleSheets=[s]</script>`,
  inserted: `${panel}<style id="rules"></style><script>rules.sheet.insertRule('${painted}')</script>`,
  density: `${panel}<style>body[data-density="compact"] ${painted}</style><script>document.body.dataset.density='compact'</script>`,
  disabled: `${panel}<style id="rules">${painted}</style><script>rules.sheet.disabled=true</script>`,
  changed: `${panel}<style id="rules">#card{padding:24px}</style><script>rules.sheet.cssRules[0].style.backgroundColor='tomato'</script>`,
  popover: '<button type="button" popovertarget="stock">Stock</button><div popover id="stock">Four left</div>',
  accordion: '<details name="faq"><summary>Shipping</summary>Free</details><details name="faq"><summary>Returns</summary>30 days</details>',
  tabs: `<div role="tablist"><button role="tab" aria-selected="true" aria-controls="a">Week</button><button role="tab" aria-selected="false" aria-controls="b">Month</button></div><section id="a" role="tabpanel">7 days</section><section id="b" role="tabpanel" hidden>30 days</section><script>for(const t of document.querySelectorAll('button'))t.onclick=()=>{for(const u of document.querySelectorAll('button')){u.setAttribute('aria-selected',String(u===t));document.getElementById(u.getAttribute('aria-controls')).hidden=u!==t}}</script>`,
  paused: `${panel}<script>const motion=card.animate([{transform:'translateY(0px)'},{transform:'translateY(80px)'}],1000);motion.pause();motion.currentTime=500</script>`,
  disclosure: `${disclosure}<style>#filters{animation:fade .1s}@keyframes fade{from{opacity:0}to{opacity:1}}</style>`,
};
const names = Object.keys(samples) as (keyof typeof samples)[];
const expectedActions: Record<string, number> = { shop: 2, dashboard: 1, popover: 1, accordion: 2, tabs: 2, disclosure: 1 };
const parent = process.argv[2];
const reloads = Number(process.argv[3] ?? '1');
if (!parent || !Number.isSafeInteger(reloads) || reloads < 1 || reloads > 10 || process.argv.length > 4) {
  throw new Error('Usage: node --import tsx bench/local.ts <scratch-directory> [loads: 1–10]');
}
await mkdir(parent, { recursive: true });
const dir = await mkdtemp(join(parent, 'local-'));
const rootDir = join(dir, 'capture');
const outDir = join(dir, 'app');
console.log(dir);
const server = createServer((req, res) => {
  const path = req.url!.slice(1);
  if (path === 'sitemap.xml') return res.writeHead(200, { 'Content-Type':'application/xml' }).end(
    '<urlset>' + names.map(name => `<url><loc>http://${req.headers.host}/${name}</loc></url>`).join('') + '</urlset>');
  if (path === 'data') return setTimeout(() => res.writeHead(200, { 'Content-Type':'application/json' }).end('{"label":"Seven complete"}'), 480);
  if (path === 'blue.png' || path === 'gold.png') {
    const png = new PNG({width: 2, height: 2});
    png.data.set(Array(4).fill(path === 'blue.png' ? [20,80,190,255] : [225,171,12,255]).flat());
    return res.writeHead(200, { 'Content-Type':'image/png' }).end(PNG.sync.write(png));
  }
  if (!Object.hasOwn(samples, path)) return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<!doctype html><html lang="en"><head>
    <meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:16px;font:16px Arial;color:#182637}main{max-width:740px;margin:auto}h1{font-size:24px}button,summary{padding:12px}@media(max-width:500px){body{margin:8px}h1{font-size:20px}}</style></head>
    <body><main><h1>${path}</h1>${samples[path as keyof typeof samples]}</main></body></html>`);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const addr = server.address();
if (!addr || typeof addr === 'string') throw new Error('Local server unavailable');
const m = await captureSite({ url: `http://127.0.0.1:${addr.port}/shop`, outDir: rootDir, rightsMode: 'owner',
  allowLocal: true, runStaticDiscovery: false, maxRoutes: names.length, maxScrollSteps: 3, maxPanelSteps: 0,
  viewports: profiles, exploreInteractions: true, maxSafeClicks: 2 }).finally(async () => {
    const closed = once(server,'close'); server.close(); server.closeAllConnections(); await closed;
  });
if (m.routes.length !== names.length) throw new Error(`Only captured ${m.routes.length} routes`);
const options = { rootDir, reloads, minSsim: 0.98, maxBoxShiftPx: 4, maxMismatchRatio: 0.02, verifyInteractions: true };
const replay = await startReplayServer({ rootDir, port: 0 });
const raw = await verifyMirrorOrRebuild({ ...options, candidateOrigin: replay.url }).finally(() => replay.close());
const app = await reconstruct({rootDir, outDir, mocks: true});
const viewer = await preview(outDir);
const react = await verifyMirrorOrRebuild({ ...options, reportDir: join(outDir, 'verification'), candidateOrigin: viewer.url }).finally(() => viewer.close());
const measurements = [];
for (const [i, name] of names.entries()) {
  const route = m.routes.find(r => new URL(r.url).pathname === '/' + name)!;
  for (const [p, profile] of profiles.entries()) {
    const view = `${route.slug}:${profile.name}`;
    const actions = JSON.parse(await readFile(join(rootDir, route.rebuildPack.interactionsByViewport![profile.name]!), 'utf8')).length;
    const dom = await readFile(join(rootDir, route.rebuildPack.postJsDomByViewport![profile.name]!), 'utf8');
    const image = name === 'picture' && p ? 'gold.png' : 'blue.png';
    const missing = ['shop','picture','custom','lazy','blob'].includes(name) && !m.assets.some(a => a.finalUrl.endsWith('/'+image) && a.observedIn?.includes(profile.name));
    const complete = !missing && actions === (expectedActions[name] ?? 0) &&
      (!['dashboard','delayed'].includes(name) || dom.includes('>Seven complete</'));
    const score = (report: typeof raw) => {
      const r = report.results.find(r => r.viewport === view)!;
      const failedAttempt = r.attempts.find(attempt => attempt.failures.length);
      return { passed: complete && !report.failedAssetIds?.length && !report.captureIssues?.length && r.status === 'passed',
        mismatch: r.pixelMismatchRatio, ssim: r.ssim, shift: r.maxBoxShiftPx, external: r.externalRequestsBlocked.length,
        loadsPassed: r.reloadsPassed, loadsTotal: r.reloadsTotal,
        actions: r.attempts.reduce((count, attempt) => count + attempt.interactionsChecked, 0),
        failures: failedAttempt?.failures.slice(0, 3) ?? [] };
    };
    const entry = { round: i < 2 ? 9 + i : 11 + (i - 2) * 2 + p, name, profile: profile.name, complete, actions,
      replay: score(raw), react: score(react) };
    measurements.push(entry);
    console.log(view, `replay=${entry.replay.loadsPassed}/${reloads}`, `react=${entry.react.loadsPassed}/${reloads}`,
      !complete ? 'incomplete capture' : entry.replay.failures[0] ?? entry.react.failures[0] ?? '');
  }
}
await writeFile(join(dir, 'local.json'), JSON.stringify({ browser: m.captureEngine.primaryVersion, reloads, assets: m.assets.length,
  warnings: app.warnings, issues: raw.captureIssues, measurements }, null, 2));
