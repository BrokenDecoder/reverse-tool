import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { captureSite } from '../src/capture.ts';
import { startReplayServer } from '../src/replay-server.ts';
import { verifyMirrorOrRebuild } from '../src/verify.ts';
import { validateCapturedAsset } from '../src/integrity.ts';
import { assetScope } from '../src/capture-policy.ts';
import { discoverAndFetch } from '../src/discover.ts';
import { BlobStore } from '../src/blob-store.ts';
import { ResumableFetcher } from '../src/fetcher.ts';
import { buildRebuildPack } from '../src/pack.ts';

async function serve(t: TestContext, handler: RequestListener) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const close = () => { if (server.listening) { server.close(); server.closeAllConnections(); } };
  t.after(close);
  return { url: `http://127.0.0.1:${address.port}`, close };
}

async function fixture(t: TestContext, handler: RequestListener) {
  const site = await serve(t, handler);
  const outDir = await mkdtemp(join(tmpdir(), 'mirror-ready-'));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  return { ...site, outDir, allowLocal: true, maxScrollSteps: 0, maxRoutes: 1,
    viewports: [{ name: 'small', width: 420, height: 380, deviceScaleFactor: 1 }] };
}

it('rejects a 200 login wall before exploring links, clicking, discovering files or comparing pixels', async t => {
  const hits: string[] = [];
  const opts = await fixture(t, (req, res) => {
    hits.push(req.url!);
    if (req.url !== '/') return res.writeHead(404).end();
    res.writeHead(200, {'content-type':'text/html'}).end(`<!doctype html><main>To continue browsing, please log in
      <input type=password><details ontoggle="fetch('/clicked')"><summary>More</summary></details>
      <a href="/more">More</a><script>function later(){return import('/lazy.js')}</script></main>`);
  });
  const m = await captureSite({ ...opts, maxRoutes: 3, maxSafeClicks: 2 });
  assert.deepEqual(m.coverage?.accessBlocks, [{routeSlug:'home', viewport:'small', reason:'login-required'}]);
  assert.equal(m.routes.length, 1);
  assert.ok(!hits.some(h => ['/more','/clicked','/lazy.js'].includes(h)));
  assert.deepEqual(JSON.parse(await readFile(join(opts.outDir,m.routes[0]!.rebuildPack.interactions),'utf8')), []);
  const r = await verifyMirrorOrRebuild({rootDir:opts.outDir, candidateOrigin:opts.url, reloads:1});
  assert.equal(r.overallStatus,'failed');
  assert.match(r.captureIssues.join(' '), /login-required/);
  assert.equal(r.results.length,0);
  assert.equal(r.diagnostics?.profilesBlocked,1);
  assert.equal(r.diagnostics?.profilesChecked,0);
  assert.deepEqual(r.diagnostics?.access, { eligible: 0, total: 1 });
  assert.equal(hits.filter(h=>h==='/').length,1);
  await assert.rejects(buildRebuildPack(opts.outDir), /accessBlocks/);
});

it('compares an accessible profile offline while marking the blocked profile incomplete', async t => {
  const opts = await fixture(t, (req, res) => {
    if (req.url !== '/') return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><main>Open catalog</main>
      <script>if(innerWidth < 500)document.querySelector('main').innerHTML='<h1>Sign in to continue</h1>'</script>`);
  });
  await captureSite({ ...opts, maxSafeClicks: 0, runStaticDiscovery: false, viewports: [
    { name: 'wide', width: 720, height: 400, deviceScaleFactor: 1 }, ...opts.viewports,
  ] });
  opts.close();
  const replay = await startReplayServer({ rootDir: opts.outDir, port: 0 });
  t.after(replay.close);
  const report = await verifyMirrorOrRebuild({ rootDir: opts.outDir, candidateOrigin: replay.url, reloads: 1 });
  assert.deepEqual(report.diagnostics?.access, { eligible: 1, total: 2 });
  assert.deepEqual(report.results.map(r => [r.viewport, r.status]), [['home:wide', 'passed']]);
  assert.equal(report.overallStatus, 'failed');
});

it('restricts discovery seeds, redirects and cached results to the selected origins', async t => {
  let hits = 0;
  const other = await serve(t, (_req, res) => { hits++; res.writeHead(200,{'content-type':'text/css'}).end('body{}'); });
  const cdn = await serve(t, (req,res) => {
    if (req.url === '/redirect.css') return res.writeHead(302,{location:other.url+'/target.css'}).end();
    res.writeHead(200,{'content-type':'text/css'}).end('main{}');
  });
  const site = await fixture(t, (_req,res)=>res.writeHead(404).end());
  const store = new BlobStore(site.outDir);
  const fetcher = new ResumableFetcher({store, rootDir:site.outDir,allowLocal:true,maxRequestsPerSecond:100});
  const opts = { store,fetcher,targetOrigin:site.url,existingAssets:[],seedFiles:[cdn.url+'/redirect.css',other.url+'/other.css',cdn.url+'/ok.css'] };
  const restricted = await discoverAndFetch({...opts,assetOrigins:[cdn.url]});
  assert.deepEqual(restricted.addedAssets.map(a=>a.finalUrl),[cdn.url+'/ok.css']);
  assert.equal(hits,0);
  await discoverAndFetch({...opts,includeExternalAssets:true});
  assert.equal(hits,2);
  const again = await discoverAndFetch({...opts,assetOrigins:[cdn.url]});
  assert.deepEqual(again.addedAssets.map(a=>a.finalUrl),[cdn.url+'/ok.css']);
  assert.equal(hits,2);
});

it('rejects malformed, private, wildcard and ambiguous origin selections', () => {
  const site='https://site.test';
  for (const origin of ['https://cdn.test/path','https://127.0.0.1','https://*.test','https://user@cdn.test','http://cdn.test','']) {
    assert.throws(()=>assetScope(site,[origin]));
  }
  assert.throws(()=>assetScope(site,['https://cdn.test'],true));
  assert.equal(assetScope(site,['https://cdn.test']).allows(new URL('https://cdn.test.other.test')),false);
});

it('groups repeated missing API calls across reloads without putting query strings into summaries', async t => {
  const opts = await fixture(t, (req,res)=>{
    if(req.url !== '/') return res.writeHead(404).end();
    res.writeHead(200,{'content-type':'text/html'}).end('<!doctype html><main>Shop</main><script>fetch("/missing?value=private");fetch("/missing?value=two")</script>');
  });
  await captureSite({...opts,maxSafeClicks:0,runStaticDiscovery:false});
  const replay=await startReplayServer({rootDir:opts.outDir,port:0});
  t.after(replay.close);
  const report=await verifyMirrorOrRebuild({rootDir:opts.outDir,candidateOrigin:replay.url,reloads:2});
  assert.equal(report.diagnostics?.captureFailures.find(g=>g.reason==='HTTP 404')?.count,2);
  assert.equal(report.diagnostics?.replayFailures.find(g=>g.reason==='HTTP 404')?.count,4);
  assert.doesNotMatch(JSON.stringify(report.diagnostics),/private/);
  assert.equal(report.overallStatus,'failed');
});

it('keeps a public page with a sign-in link, replays an allowed CDN and an explicitly empty API response offline', async t => {
  const cdn = await serve(t, (req,res) => {
    if (req.url === '/icon.svg') return res.writeHead(200,{'content-type':'image/svg+xml'}).end('<svg xmlns="http://www.w3.org/2000/svg" width="56" height="56"><circle cx="28" cy="28" r="28" fill="red"/></svg>');
    res.writeHead(404).end();
  });
  const opts = await fixture(t, (req,res)=>{
    if(req.url === '/ping') return res.writeHead(200,{'content-type':'text/plain','content-length':'0'}).end();
    if(req.url !== '/') return res.writeHead(404).end();
    res.writeHead(200,{'content-type':'text/html'}).end(`<!doctype html><a href="/login">Log in</a><div hidden>Sign in to continue<input type=password></div>
      <main>Catalog<img src="${cdn.url}/icon.svg"><output></output></main>
      <script>fetch('/ping').then(r=>document.querySelector('output').textContent=r.status)</script>`);
  });
  const m=await captureSite({...opts,assetOrigins:[cdn.url],maxSafeClicks:0,runStaticDiscovery:false});
  assert.ok(m.assets.some(a=>a.finalUrl===cdn.url+'/icon.svg'));
  assert.ok(m.apiMocks.some(a=>a.url===opts.url+'/ping' && a.status===200));
  assert.deepEqual(m.integritySummary.runtimeFailures,[]);
  opts.close(); cdn.close();
  const replay=await startReplayServer({rootDir:opts.outDir,port:0});
  t.after(replay.close);
  const report=await verifyMirrorOrRebuild({rootDir:opts.outDir,candidateOrigin:replay.url,reloads:1});
  assert.equal(report.overallStatus,'passed', JSON.stringify(report.results[0]?.attempts[0]?.failures));
  assert.equal(report.results[0]?.pixelMismatchRatio,0);
  assert.deepEqual(report.diagnostics?.access, { eligible: 1, total: 1 });
});

it('stops a replay reload loop and reports the navigation failure separately', async t => {
  let looping = false;
  let navigations = 0;
  const opts = await fixture(t, (req, res) => {
    if (req.url !== '/') return res.writeHead(404).end();
    const reload = looping && ++navigations < 8;
    res.writeHead(200, { 'content-type': 'text/html' }).end(
      '<!doctype html><main>Catalog</main>' + (reload ? '<script>setTimeout(()=>location.reload(), 10)</script>' : ''),
    );
  });
  await captureSite({ ...opts, maxSafeClicks: 0, runStaticDiscovery: false });
  looping = true;
  const report = await verifyMirrorOrRebuild({ rootDir: opts.outDir, candidateOrigin: opts.url, reloads: 1 });
  assert.equal(report.overallStatus, 'failed');
  assert.ok(navigations <= 3);
  assert.equal(report.diagnostics?.replayFailures.find(g => g.reason === 'Repeated navigation')?.count, 1);
  assert.equal(report.results[0]?.pixelMismatchRatio, null);
  assert.equal(report.results[0]?.ssim, null);
  assert.deepEqual(report.topWorstDiffs, []);
});

it('keeps missing, malformed and truncated bodies as failures', () => {
  const input={url:'https://example.test/ping', status:200, bytes:Buffer.alloc(0),contentType:'text/plain',requestType:'fetch'};
  assert.equal(validateCapturedAsset({...input,declaredContentLength:0}).ok,true);
  for(const override of [{},{declaredContentLength:10},{declaredContentLength:0,requestType:'document'},
    {declaredContentLength:0,contentType:'application/json'},{declaredContentLength:0,url:'https://example.test/logo.png'}]) {
    assert.equal(validateCapturedAsset({...input,...override}).ok,false);
  }
});
