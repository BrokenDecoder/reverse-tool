import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { chromium } from 'playwright';
import { captureSite, performSafeScrollSweep } from '../src/capture.ts';
import { buildOfflineCspHeader, sanitizeHtmlForReplay } from '../src/replay-sanitize.ts';
import { startReplayServer } from '../src/replay-server.ts';
import { verifyMirrorOrRebuild } from '../src/verify.ts';

it('localizes dynamic image properties, attributes and responsive candidates before CSP checks', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block' });
  const html = sanitizeHtmlForReplay('<!doctype html><head><base href="/sub/"></head><body></body>', {
    targetOrigin: 'https://example.test', externalOrigins: ['https://cdn.example.test'],
  });
  const requests: string[] = [];
  await page.route('**/*', route => {
    const url = route.request().url();
    if (route.request().isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: html,
      headers: { 'content-security-policy': buildOfflineCspHeader() } });
    requests.push(url);
    return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>' });
  });
  await page.goto('http://127.0.0.1/');
  const result = await page.evaluate(async () => {
    const images = Array.from({ length: 4 }, () => new Image());
    images[0]!.src = 'https://example.test/a,b.png';
    images[1]!.setAttribute('SRC', 'https://cdn.example.test/file.png?size=4');
    images[2]!.srcset = 'https://cdn.example.test/x,y.png 1x, https://example.test/b.png 2x';
    images[3]!.src = 'relative.png';
    const preload = document.createElement('link');
    preload.rel = 'preload';
    preload.as = 'image';
    preload.href = 'https://example.test/a,b.png';
    preload.imageSrcset = 'https://example.test/a,b.png 1x';
    const script = document.createElement('script');
    script.src = 'https://cdn.example.test/modules/a.js';
    const source = document.createElement('source');
    const implicit = document.createElement('link');
    implicit.setAttribute('imagesrcset', '\n https://example.test/one.jpg,\n https://cdn.example.test/two.jpg 2x');
    source.setAttribute('srcset', 'data:image/png;base64,AA== 1x, https://example.test/c.png 2x');
    await Promise.all(images.map(img => img.decode().catch(() => undefined)));
    return { widths: images.map(i => i.naturalWidth), srcset: source.srcset, implicit: implicit.imageSrcset, script: script.getAttribute('src'),
      preload: preload.getAttribute('href'), candidates: preload.imageSrcset };
  });
  assert.equal(result.preload, '/a,b.png');
  assert.equal(result.implicit, '\n /one.jpg,\n /__ext/cdn.example.test/two.jpg 2x');
  assert.equal(result.candidates, '/a,b.png 1x');
  assert.equal(result.script, '/__ext/cdn.example.test/modules/a.js');
  assert.deepEqual(result.widths, [8, 8, 8, 8]);
  assert.equal(result.srcset, 'data:image/png;base64,AA== 1x, /c.png 2x');
  assert.deepEqual(requests.sort(), ['/__ext/cdn.example.test/file.png?size=4', '/__ext/cdn.example.test/x,y.png', '/a,b.png', '/sub/relative.png'].map(s => `http://127.0.0.1${s}`).sort());
});

it('replays distinct RSC bodies by profile and refuses unresolved conflicts', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'mirror-rsc-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const server = createServer((req, res) => {
    if (req.url === '/details' && req.headers.rsc === '1') {
      return res.writeHead(200, { 'content-type': 'text/x-component', vary: 'Accept',
        'x-vinext-rsc-compatibility-id': String(req.headers['x-layout']), 'x-custom-private': 'do-not-copy' }).end(req.headers['x-layout']);
    }
    if (req.url?.startsWith('/config?')) {
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(req.headers['x-layout']));
    }
    if (req.url !== '/') return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><main></main><script>
      const layout=innerWidth<600?'Compact':'Expanded';
      fetch('/config?v=3&_='+Date.now(),{method:'POST', headers:{'x-layout':layout}});
      fetch('/details',{headers:{rsc:'1',accept:'text/x-component','x-layout':layout}})
        .then(r=>r.headers.get('x-vinext-rsc-compatibility-id')===layout?r.text():'Wrong deployment')
        .then(text=>document.querySelector('main').textContent=text);
    </script>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const manifest = await captureSite({ url: `http://127.0.0.1:${address.port}`, outDir: rootDir, allowLocal: true,
    runStaticDiscovery: false, maxScrollSteps: 0, maxSafeClicks: 0, viewports: [
      { name: 'wide', width: 800, height: 420, deviceScaleFactor: 1 },
      { name: 'small', width: 480, height: 420, deviceScaleFactor: 1 },
    ] }).finally(() => { server.close(); server.closeAllConnections(); });
  assert.deepEqual(manifest.integritySummary.runtimeFailures, []);
  const replay = await startReplayServer({ rootDir, port: 0 });
  t.after(() => replay.close());
  const headers = { rsc: '1', accept: 'text/x-component' };
  const url = `${replay.url}/details`;
  assert.equal((await fetch(url, { headers })).status, 404);
  assert.equal((await fetch(url, { headers: { ...headers, 'x-mirror-profile': 'unknown' } })).status, 404);
  const small = await fetch(url, { headers: { ...headers, 'x-mirror-profile': 'small' } });
  assert.equal(small.headers.get('x-custom-private'), null);
  assert.equal(small.headers.get('x-vinext-rsc-compatibility-id'), 'Compact');
  assert.equal(await small.text(), 'Compact');
  const init = { method: 'POST', headers: { 'x-mirror-profile': 'wide' } };
  const config = `${replay.url}/config?_=1700000000000&v=3`;
  assert.equal(await (await fetch(config, init)).text(), '"Expanded"');
  assert.equal((await fetch(config, { method: 'POST' })).status, 404);
  for (const query of ['v=3&_=123', 'v=4&_=1700000000000', 'v=3', 'v=3&_=1700000000000&_=1700000000001']) {
    assert.equal((await fetch(`${replay.url}/config?${query}`, init)).status, 404);
  }
  await assert.rejects(startReplayServer({ rootDir, port: 0, profile: 'typo' }), /Unknown replay profile/);
  const report = await verifyMirrorOrRebuild({ rootDir, candidateOrigin: replay.url, reloads: 1 });
  assert.equal(report.overallStatus, 'passed', JSON.stringify(report.results.map(r => r.attempts[0]?.failures)));
});

it('discovers Flight preload hints and Vite chunks beyond the runtime count', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'mirror-preload-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url!);
    if (req.url === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end(
      `<script src="/boot.js"></script><script>fetch('/data',{headers:{rsc:'1'}})</script>`);
    if (req.url === '/boot.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(
      `const __vite__mapDeps=(i,d=['./lazy.js'])=>d[i]`);
    if (req.url === '/data') return res.writeHead(200, { 'content-type': 'text/x-component' }).end([
      ':HL["/lazy.css","style"]', ':HL["/thumb?w=320","image"]', ':HL["/skip","fetch"]',
      ':HL["/broken.css"', '0:["/ignore.js"]', ':HL["/lazy.css","style"]',
    ].join('\n'));
    if (req.url === '/lazy.css') return res.writeHead(200, { 'content-type': 'text/css' }).end('body{}');
    if (req.url === '/lazy.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end('export default 1');
    if (req.url === '/thumb?w=320') return res.writeHead(200, { 'content-type': 'image/svg+xml' }).end('<svg/>');
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const manifest = await captureSite({ url: `http://127.0.0.1:${addr.port}`, outDir: rootDir, allowLocal: true,
    maxRoutes: 1, maxScrollSteps: 0, maxSafeClicks: 0, maxTotalAssets: 12,
    viewports: [{ name: 'wide', width: 800, height: 420, deviceScaleFactor: 1 }],
  }).finally(() => { server.close(); server.closeAllConnections(); });
  assert.ok(!requests.includes('/skip') && !requests.includes('/ignore.js'));
  const replay = await startReplayServer({ rootDir, port: 0 });
  t.after(() => replay.close());
  for (const path of ['/lazy.css', '/thumb?w=320', '/lazy.js']) {
    assert.equal(requests.filter(u => u === path).length, 1, path);
    assert.equal((await fetch(replay.url + path)).status, 200, path);
  }
  assert.equal(manifest.integritySummary.hashMatched, manifest.assets.length);
});

it('discovers deferred Flight preloads while ignoring data records and unrecognized hints', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'mirror-hints-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const server = createServer((req, res) => {
    switch (req.url) {
      case '/': return res.writeHead(200, { 'content-type': 'text/html' })
        .end(`<script>fetch('/flight',{headers:{rsc:'1'}})</script>`);
      case '/flight': return res.writeHead(200, { 'content-type': 'text/x-component' }).end([
        ':HL["/deferred.css","style",{}]', 'a:HL["/image?w=7,8","image"]', ':HL[broken',
        '5:["/unrelated.js","script"]', ':HL["/not-an-asset","fetch"]',
      ].join('\n'));
      case '/deferred.css': return res.writeHead(200, { 'content-type': 'text/css' }).end('body{color:red}');
      default: return res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const m = await captureSite({ url: `http://127.0.0.1:${addr.port}`, outDir: rootDir, allowLocal: true,
    maxScrollSteps: 0, maxSafeClicks: 0, maxRoutes: 1,
    viewports: [{ name: 'test', width: 640, height: 480, deviceScaleFactor: 1 }],
  }).finally(() => { server.close(); server.closeAllConnections(); });
  const paths = m.assets.map(a => new URL(a.url).pathname + new URL(a.url).search);
  assert.ok(paths.includes('/deferred.css') && paths.includes('/image?w=7,8'));
  assert.ok(!paths.includes('/unrelated.js') && !paths.includes('/not-an-asset'));
});

it('reports a cancelled image separately only when its variant succeeded in the same profile', async t => {
  const rootDir = await mkdtemp(join(tmpdir(), 'mirror-cancel-'));
  t.after(() => rm(rootDir, { recursive: true, force: true }));
  const server = createServer((req, res) => {
    if (req.url === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end(`
      <img src="/retry"><img src="/missing"><img src="/private"><script>
      if(innerWidth > 500){
        setTimeout(()=>{for(const img of document.images) img.removeAttribute('src')}, 100);
        setTimeout(()=>{document.images[0].src='/retry';document.images[2].src='/private'}, 240);
      }</script>`);
    if (['/retry','/missing','/private'].includes(req.url!)) return setTimeout(() => {
      res.writeHead(200, { 'content-type': 'image/svg+xml', vary: req.url === '/private' ? 'Cookie' : 'Accept' })
        .end('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
    }, 500);
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const m = await captureSite({ url: `http://127.0.0.1:${addr.port}`, outDir: rootDir, allowLocal: true,
    maxScrollSteps: 0, maxSafeClicks: 0, maxRoutes: 1, runStaticDiscovery: false,
    viewports: [800, 400].map(width => ({ name: `p${width}`, width, height: 480, deviceScaleFactor: 1 })),
  }).finally(() => { server.close(); server.closeAllConnections(); });
  const { runtimeFailures, recoveredImageRequests, errors } = m.integritySummary;
  assert.deepEqual(runtimeFailures?.map(f => new URL(f.url).pathname).sort(), ['/missing', '/private']);
  assert.equal(errors, 2);
  assert.deepEqual(recoveredImageRequests, [{ url: `${m.targetOrigin}/retry`, viewport: 'p800', reason: 'net::ERR_ABORTED',
    assetId: m.assets.find(a => a.url.endsWith('/retry'))?.id }]);
});

it('waits for a slow first feed page and sweeps the additional content', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 500, height: 400 } });
  await page.route('**/*', async route => {
    if (route.request().isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: `<!doctype html>
      <main style="height:110vh"></main><script>addEventListener('scroll',async()=>{
        const res=await fetch('/feed'); document.querySelector('main').style.height=await res.text();
      },{once:true})</script>` });
    await new Promise(resolve => setTimeout(resolve, 2550));
    await route.fulfill({ body: '240vh' });
  });
  await page.goto('http://127.0.0.1/');
  const sweep = await performSafeScrollSweep(page, 5);
  assert.equal(sweep.timedOut, false);
  assert.ok(sweep.reachedBottom && sweep.steps > 1);
  assert.equal(await page.evaluate(() => scrollY), 0);
});
