import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import { captureSite } from '../src/capture.ts';
import { reconstruct } from '../src/reconstruct.ts';
import { buildApp, preview } from '../src/project-tools.ts';

it('requires declared rights and a fresh project directory', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'kit-policy-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  for (const mode of [undefined, 'study', 'unknown']) {
    await writeFile(join(rootDir, 'manifest.json'), JSON.stringify({ rights: { mode } }));
    await assert.rejects(reconstruct({ rootDir, outDir: join(rootDir, 'app') }), /owner or licensed/);
    assert.deepEqual(await readdir(rootDir), ['manifest.json']);
  }
});

it('builds a standalone editable multi-route app and verifies both responsive profiles offline', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kit-react-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const rootDir = join(dir, 'capture'), outDir = join(dir, 'app');
  const icon = new PNG({ width: 24, height: 24 });
  icon.data.fill(255);
  const server = createServer((req, res) => {
    if (req.url === '/icon.png') return res.writeHead(200, { 'content-type': 'image/png' }).end(PNG.sync.write(icon));
    if (req.url === '/catalog') return res.writeHead(200, { 'content-type': 'application/json' }).end('{"name":"Apple orchard"}');
    if (req.url === '/css/list.css') return res.writeHead(200, { 'content-type': 'text/css' }).end('footer { padding-left: 6px }');
    if (req.url === '/css/main.css') return res.writeHead(200, { 'content-type': 'text/css' }).end(`@import 'list.css' layer(base);
      :root{--ink: #193245} body.store { color:var(--ink); background:linen }
      header { padding:20px; background:url(../icon.png) no-repeat right center }
      @media(max-width:500px){header{background-color:pink}} @keyframes grow{to{opacity:1}}`);
    if (req.url === '/info') return res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html>
      <main><h1>About the farm</h1><svg width="60" height="24"><defs>
      <radialGradient id="fruit" fr="2%" spreadMethod="reflect"><stop stop-color="red"/></radialGradient></defs>
      <circle cx="20" cy="12" r="10" fill="url(#fruit)"/></svg>
      <table border="1" cellpadding="5"><col width="25"><tbody><tr><td width="65" height="20">Apples</td></tr></tbody></table>
      <ol reversed type="I"><li value="2">First pick</li></ol>
      <time datetime="2026-01-01">Opening day</time><meter min="1" max="3" value="2"></meter></main>`);
    if (req.url !== '/') return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><html lang="en"><head><title>Farm</title>
      <meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/css/main.css" media="screen">
      <style>section{background:image-set('/icon.png' 1x, '/icon.png' 2x) no-repeat right bottom}</style></head>
      <body class="store"><header><nav><a href="/info">Info</a></nav></header><main><section>
      <h1></h1><p style="color: teal">{fresh} &amp; &lt;safe&gt;</p><img src="/icon.png" alt="Fruit">
      <button aria-expanded="false" aria-controls="hours" onclick="hours.hidden=!hours.hidden;this.setAttribute('aria-expanded',String(!hours.hidden))">Hours</button>
      <div hidden id="hours">Nine to five</div><details><summary>Season</summary>Summer</details>
      <div role="tablist"><button role="tab" aria-controls="one" aria-selected="true">One</button><button role="tab" aria-controls="two" aria-selected="false">Two</button></div>
      <div id="one" role="tabpanel">First panel</div><div id="two" role="tabpanel" hidden>Second panel</div>
      <svg viewBox="0 0 24 24" width="24" height="24"><path d="M0 0h12v12z" stroke-width="2" fill-rule="evenodd"/></svg>
      </section></main><footer id="stand">Farm stand</footer><input type="hidden" value="omit-this-value">
      <script>window.untrustedMarker=true;fetch('/catalog').then(r=>r.json()).then(d=>document.querySelector('h1').textContent=d.name);
      const motion = document.querySelector('footer').animate([{opacity:0.5},{opacity:1}], 1000);
      motion.pause(); motion.currentTime = 500;
      if(innerWidth<500)document.querySelector('footer').textContent='Small stand'</script></body></html>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const manifest = await captureSite({ url: `http://127.0.0.1:${addr.port}`, outDir: rootDir, rightsMode: 'licensed',
    viewports: [360, 960].map(width => ({ name: `vp${width}`, width, height: 600, deviceScaleFactor: 1 })),
    allowLocal: true, maxRoutes: 2, runStaticDiscovery: false, maxSafeClicks: 2 }).finally(async () => {
      const closed = once(server, 'close'); server.close(); server.closeAllConnections(); await closed;
    });
  assert.equal(manifest.routes.length, 2);
  await writeFile(join(rootDir, 'results.json'), 'original');
  const result = await reconstruct({ rootDir, outDir, mocks: true, verify: true, reloads: 1 });
  assert.equal(result.report?.overallStatus, 'passed', JSON.stringify(result.report?.results.map(r => r.attempts[0]?.failures)));
  assert.equal(result.report.results.length, 4);
  assert.equal(result.report.results.reduce((n, r) => n + r.attempts[0]!.interactionsChecked, 0), 4);
  assert.equal(await readFile(join(rootDir, 'results.json'), 'utf8'), 'original');
  await assert.rejects(reconstruct({ rootDir, outDir }), /already exists/);
  const components = join(outDir, 'src/components');
  const files = await readdir(components);
  const code = (await Promise.all(files.map(f => readFile(join(components, f), 'utf8')))).join('\n');
  assert.match(code, /<header/);
  assert.match(code, /<section/);
  assert.match(code, /<h1>\s*\{data\[/);
  assert.match(code, /aria-controls="hours"/);
  assert.match(code, /<summary>Season<\/summary>/);
  assert.doesNotMatch(code, /dangerouslySetInnerHTML|untrustedMarker|omit-this-value|<script|\.hidden=!/);
  assert.equal((await readdir(join(outDir, 'public/assets'))).length, 1);
  const css = await readFile(join(outDir, 'src/styles/page1.css'), 'utf8');
  assert.match(css, /@keyframes grow/);
  assert.match(css, /image-set\("\/assets\//);
  assert.deepEqual(result.warnings, []);
  const mock = join(outDir, 'src/mocks/data.json');
  await writeFile(mock, (await readFile(mock, 'utf8')).replaceAll('Apple orchard', 'Pear orchard'));
  await buildApp(outDir, [join(process.cwd(), 'node_modules')]);
  const app = await preview(outDir);
  t.after(() => app.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 960, height: 600 } });
  page.setDefaultTimeout(3000);
  await page.goto(app.url);
  assert.equal(await page.innerText('h1'), 'Pear orchard');
  assert.equal(await page.innerText('footer'), 'Farm stand');
  assert.deepEqual(await page.locator('footer').evaluate(el => [getComputedStyle(el).paddingLeft,
    getComputedStyle(el).opacity, el.getAnimations()[0]?.playState]), ['6px', '0.75', 'paused']);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.waitForFunction(() => !document.querySelector('footer')!.getAnimations().length);
  await page.getByRole('tab', { name: 'One' }).press('ArrowRight');
  assert.equal(await page.getByRole('tabpanel').innerText(), 'Second panel');
  await page.setViewportSize({ width: 360, height: 600 });
  await page.getByText('Small stand').waitFor();
  await page.getByText('Info').click();
  await page.getByText('About the farm').waitFor();
  assert.equal(await page.locator('meter').getAttribute('value'), '2');
  assert.equal((await fetch(app.url + '/src/mocks/data.json')).status, 404);
});
