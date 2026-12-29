import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { captureSite } from '../src/capture.ts';
import { buildRebuildPack } from '../src/pack.ts';
import { decodeDocument } from '../src/integrity.ts';
import { startReplayServer } from '../src/replay-server.ts';
import { verifyMirrorOrRebuild } from '../src/verify.ts';
import { validateProfiles } from '../src/profiles.ts';
import { variantHeaders, VariantIndex } from '../src/variants.ts';

it('validates profile files before launching a browser', async () => {
  const examples = validateProfiles(JSON.parse(await readFile('profiles.example.json', 'utf8')));
  const base = examples[0]!;
  for (const change of [{ width: -1 }, { height: 1.5 }, { locale: 'bad_locale' }, { deviceScaleFactor: 0 },
      { name: '../foo' }, { width: 8000, height: 8000 }, { hasTouch: 1 }, { colorScheme: 'blue' }, { timezone: 'x' }]) {
    assert.throws(() => validateProfiles([{ ...base, ...change }]), /viewport/);
  }
  assert.throws(() => validateProfiles([base, { ...base, name: base.name.toUpperCase() }]));
});

it('selects only allowed Vary fields and refuses ambiguous recorded bodies', () => {
  const varyBy = variantHeaders('Cookie, Accept-Language, X-User', { cookie: 'private', 'accept-language': 'es', 'x-user': 'private' });
  assert.deepEqual(varyBy, { 'accept-language': 'es' });
  const index = new VariantIndex();
  index.add('entry', { varyBy, sha256: 'a' });
  assert.equal(index.match('entry', { 'accept-language': 'es' })?.sha256, 'a');
  assert.equal(index.match('entry', { 'accept-language': 'en' }), undefined);
  index.add('entry', { varyBy, sha256: 'b' });
  assert.equal(index.match('entry', { 'accept-language': 'es' }), undefined);
  assert.equal(index.match('entry', { 'accept-language': 'es' }, 'wide'), undefined);
  index.add('overlap', { varyBy, sha256: 'a', observedIn: ['wide', 'small'] });
  index.add('overlap', { varyBy, sha256: 'b', observedIn: ['wide'] });
  assert.equal(index.match('overlap', { 'accept-language': 'es' }, 'wide'), undefined);
  assert.equal(index.match('overlap', { 'accept-language': 'es' }, 'small')?.sha256, 'a');
  assert.equal(index.match('overlap', { 'accept-language': 'en' }, 'small'), undefined);
});

it('selects only unambiguous compatible images and keeps API and device selectors strict', () => {
  const index = new VariantIndex();
  const image = { resourceType: 'image', contentType: 'image/avif', sha256: 'a', varyBy: { accept: 'image/jxl,image/avif' } };
  index.add('img', image);
  assert.equal(index.match('img', { accept: 'image/avif,image/webp' }), image);
  assert.equal(index.match('img', { accept: 'image/avif;q=0, image/*' }), undefined);
  index.add('img', { ...image, sha256: 'b', varyBy: { accept: 'image/avif' } });
  assert.equal(index.match('img', { accept: 'image/*' }), undefined);
  assert.equal(index.match('img', { accept: 'image/avif' })?.sha256, 'b');
  index.add('api', { ...image, resourceType: 'fetch' });
  assert.equal(index.match('api', { accept: '*/*' }), undefined);
  index.add('mobile', { ...image, varyBy: { ...image.varyBy, 'sec-ch-ua-mobile': '?1' } });
  assert.equal(index.match('mobile', { accept: 'image/avif', 'sec-ch-ua-mobile': '?0' }), undefined);
});

it('distinguishes empty responses that have different HTTP statuses', () => {
  const index = new VariantIndex();
  const ack = { sha256: 'same-empty-body', status: 200, observedIn: ['phone'] };
  const noContent = { ...ack, status: 204, observedIn: ['desktop'] };
  index.add('api', ack);
  index.add('api', noContent);
  assert.equal(index.match('api', {}), undefined);
  assert.equal(index.match('api', {}, 'desktop'), noContent);
  assert.equal(index.match('api', {}, 'phone'), ack);
});

it('exports media queries, styles and animation evidence, then replays localized HTML and CSS offline', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mirror-responsive-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const server = createServer((req, res) => {
    const spanish = req.headers['accept-language']?.startsWith('es');
    const vary = 'Accept-Language, Accept';
    const contentType = spanish ? 'text/html; charset=windows-1252' : 'text/html';
    if (req.url === '/') return res.writeHead(200, { vary, 'content-type': contentType }).end(Buffer.from(`<!doctype html>
      <meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/grid.css">
      <main><h1>${spanish ? 'Catálogo' : 'Catalog café'}</h1><details><summary>Options</summary>More</details></main>`, 'latin1'));
    if (req.url === '/grid.css') return res.writeHead(200, { vary, 'content-type': 'text/css' }).end(`
      body {font-size:${spanish ? 16 : 18}px} main {display:grid} @keyframes pulse { from{opacity:1} to{opacity:0.5} }
      @media(min-width: 700px) {main{grid-template-columns:1fr 1fr}}
      @media(prefers-color-scheme: dark) {body{color:white;background:black}}
      @media(prefers-reduced-motion: no-preference) {h1{animation:pulse 5s ease-in-out infinite paused}}`);
    res.writeHead(404).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { if (server.listening) server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const manifest = await captureSite({ url: `http://127.0.0.1:${addr.port}`, outDir: dir, allowLocal: true,
    runStaticDiscovery: false, maxScrollSteps: 0, verifyStaticHashes: true, viewports: [
      { name: 'small', width: 699, height: 440, deviceScaleFactor: 1, locale: 'es-ES', reducedMotion: 'reduce', colorScheme: 'dark' },
      { name: 'large', width: 700, height: 440, deviceScaleFactor: 1, locale: 'en-GB', reducedMotion: 'no-preference' },
    ] });
  await new Promise<void>(resolve => server.close(() => resolve()));
  const packed = await buildRebuildPack(dir);
  assert.equal(packed.interactionDiffCount, 2);
  const dom = manifest.routes[0]!.rebuildPack.postJsDomByViewport!;
  assert.match(await readFile(join(dir, dom.small!), 'utf8'), /Catálogo/);
  assert.match(await readFile(join(dir, dom.large!), 'utf8'), /Catalog café/);
  assert.match(await readFile(join(dir, manifest.routes[0]!.rawHtmlPath), 'utf8'), /Catálogo/);
  const doc = manifest.assets.find(a => a.id === manifest.routes[0]!.documentAssetId)!;
  assert.match(doc.varyBy?.accept ?? '', /text\/html/);
  assert.equal(doc.documentEncoding?.toLowerCase(), 'windows-1252');
  const noHeader = { ...doc, responseHeaders: {} };
  const meta = '<meta charset="windows-1252">Catálogo';
  assert.equal(decodeDocument(Buffer.from(meta), noHeader), meta);
  assert.equal(decodeDocument(Buffer.from('Catálogo'), noHeader), 'CatÃ¡logo');
  const replay = await startReplayServer({ rootDir: dir, port: 0 });
  t.after(() => replay.close());
  assert.equal((await fetch(replay.url, { headers: { 'accept-language': 'de' } })).status, 404);
  assert.equal((await fetch(replay.url, { headers: { ...doc.varyBy, accept: 'text/html' } })).status, 200);
  const report = await verifyMirrorOrRebuild({ rootDir: dir, candidateOrigin: replay.url, reloads: 1, verifyInteractions: true });
  assert.equal(report.overallStatus, 'passed', JSON.stringify(report));
  assert.equal(manifest.integritySummary.independentChecks?.matched, 2);
  const artifacts = JSON.parse(await readFile(join(dir, 'rebuild-pack/design/responsive.json'), 'utf8'));
  const [small, large] = artifacts.profiles;
  assert.equal(small.tokens.fontSizes.some((f: {value:string}) => f.value === '16px'), true);
  assert.equal(large.tokens.fontSizes.some((f: {value:string}) => f.value === '18px'), true);
  assert.equal(small.routes[0].animations.length, 0);
  assert.equal(large.routes[0].animations[0].name, 'pulse');
  assert.equal(large.routes[0].animations[0].timing.duration, 5000);
  assert.equal(large.routes[0].animations[0].keyframes.length, 2);
  assert.equal(small.routes[0].media['(min-width: 700px)'], false);
  assert.equal(large.routes[0].media['(min-width: 700px)'], true);
  assert.equal(small.routes[0].media['(prefers-color-scheme: dark)'], true);
});
