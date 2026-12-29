import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BlobStore } from '../src/blob-store.ts';
import { Resources } from '../src/reconstruct-resources.ts';
import type { AssetRecord } from '../src/types.ts';
import { sha256Hex } from '../src/utils.ts';

const base = 'https://fixture.invalid/page/';
const absolute = (path: string) => new URL(path, base).href;

function fixture() {
  const assets: AssetRecord[] = [];
  const bodies = new Map<string, Buffer>();
  const reads: string[] = [];
  class MemoryStore extends BlobStore {
    override async get(hash: string) {
      reads.push(hash);
      const bytes = bodies.get(hash);
      if (!bytes) throw new Error('Missing fixture blob');
      return bytes;
    }
  }
  function add(path: string, body: string, extra: Partial<AssetRecord> = {}) {
    const bytes = Buffer.from(body);
    const sha256 = sha256Hex(bytes);
    bodies.set(sha256, bytes);
    assets.push({ id: path, url: absolute(path), finalUrl: absolute(path), redirectChain: [],
      method: 'GET', status: 200, contentType: 'text/css', resourceType: 'stylesheet',
      discoverySource: 'fixture', sourceTier: 'exact source', sha256, hashVerified: true,
      decodedBytes: bytes.length, blobPath: `blobs/${sha256}`, responseHeaders: {},
      sourceMapAssetId: null, ...extra });
    return sha256;
  }
  return { add, reads, bodies, create: () => new Resources(assets, 'desktop', new MemoryStore('.')) };
}

test('01 linked CSS expands nested captures in cascade order, including repeated siblings', async () => {
  const f = fixture();
  f.add('root', '@import "a"; @import url(b); @import "a"; .root{color:red}');
  f.add('a', '@import "deep"; .a{color:blue}');
  f.add('deep', '.deep{color:lime}');
  f.add('b', '.b{color:gray}');
  const r = f.create();
  const css = await r.stylesheet(absolute('root'));
  assert.deepEqual(css.match(/\.\w+/g), ['.deep', '.a', '.b', '.deep', '.a', '.root']);
  assert.doesNotMatch(css, /@import/);
  assert.equal(r.warnings.size, 0);
});

test('02 inline blocks resolve against the document base and ignore import-like text', async () => {
  const f = fixture();
  f.add('colors?v=2', '.colors{color:red}');
  const r = f.create();
  const css = await r.styleBlock(Buffer.from(`/* @import 'ghost'; */ @import './colors?v=2#x'; p:after{content:'@import fake'}`), base);
  assert.match(css, /\.colors[\s\S]*@import fake/);
  assert.equal(f.reads.length, 1);
  assert.equal(r.warnings.size, 0);
});

test('03 redirects set the base at every level, including image sets, fragments and fonts', async () => {
  const f = fixture();
  f.add('root', '@import "child";', { finalUrl: absolute('/redirect/main') });
  f.add('/redirect/child', `@font-face{font-family:Local;src:url(../a.woff2)} .art{background:image-set('pic.png#icon' 1x, url(pic.png) 2x);--art:image-set('pic.png#small' 1x type('image/png'))}`,
    { finalUrl: absolute('/cdn/css/sheet') });
  const png = f.add('/cdn/css/pic.png', 'pic', { contentType: 'image/png', resourceType: 'image' });
  const font = f.add('/cdn/a.woff2', 'font', { contentType: 'font/woff2', resourceType: 'font' });
  const r = f.create();
  const css = await r.stylesheet(absolute('root'));
  assert.ok(css.includes(`/assets/${png}.png#icon`));
  assert.ok(css.includes(`/assets/${png}.png#small`));
  assert.match(css, /type\("image\/png"\)/);
  assert.ok(css.includes(`/assets/${font}.woff2`));
  assert.equal(r.files.size, 2);
  assert.equal(r.warnings.size, 0);
});

test('04 preserves layer ordering, dotted names, anonymous and unlayered imports', async () => {
  const f = fixture();
  f.add('root', `@layer base, ui; @import 'a' layer(ui.forms); @import 'b' layer; @import 'c';`);
  for (const name of ['a', 'b', 'c']) f.add(name, `.${name}{color:green}`);
  const css = await f.create().stylesheet(absolute('root'));
  assert.match(css, /@layer base, ui;\s*@layer ui\.forms\s*\{\s*\.a/);
  assert.match(css, /@layer\s*\{\s*\.b[^}]+\}\s*\}\s*\.c/);
  const repeated = await f.create().styleBlock(Buffer.from(`@import 'a' layer(ui); @import 'b'; @import 'c' layer(ui);`), base);
  assert.deepEqual(repeated.match(/\.\w+/g), ['.a', '.b', '.c']);
});

test('05 supports, import media and element media all guard the correct rules', async () => {
  const f = fixture();
  f.add('root', `@import 'a' layer(ui) supports(display:grid) screen, print; .root{color:blue}`);
  f.add('a', '.child{display:grid}');
  const r = f.create();
  const css = await r.stylesheet(absolute('root'), '(orientation: landscape)');
  assert.match(css, /^@media \(orientation: landscape\)\s*\{\s*@supports \(display: grid\)\s*\{\s*@media screen, print\s*\{\s*@layer ui\s*\{\s*\.child/);
  assert.match(css, /\}\s*\}\s*\}\s*\}\s*\.root[^}]+\}\s*\}\s*$/);
  assert.match(await r.styleBlock(Buffer.from(`@import 'a';`), base, 'print'), /^@media print\s*\{\s*\.child/);
  assert.equal(await r.styleBlock(Buffer.from('.secret{color:red}'), base, 'print {} body'), '');
  assert.equal(r.css(Buffer.from('.secret{color:red}'), base, false, 'print {} body'), '');
  assert.equal(r.css(Buffer.from('@import "a";'), base, false, 'screen'), '');
});

test('06 detects redirected cycles without discarding adjacent rules or later imports', async () => {
  const f = fixture();
  f.add('root', `@import 'b'; .root{color:red}`, { finalUrl: absolute('alias') });
  f.add('b', `@import 'alias#x'; @import 'other'; .b{color:blue}`);
  f.add('other', '.other{width:1px}');
  const r = f.create();
  const css = await r.stylesheet(absolute('root'));
  assert.deepEqual(css.match(/\.\w+/g), ['.other', '.b', '.root']);
  assert.equal(f.reads.length, 3);
  assert.match([...r.warnings].join(' '), /cycle/i);
});

test('07 depth, fan-out and cumulative byte budgets bound expansion and reset per root', async () => {
  const f = fixture();
  for (let i = 0; i < 40; i++) f.add(`${i}`, `@import '${i + 1}'; .item${i}{color:red}`);
  f.add('wide', `@import 'a';`.repeat(200) + '.wide{color:blue}');
  f.add('a', '.a{color:red}');
  f.add('big', `@import 'huge'; .big{color:red}`);
  const huge = f.add('huge', '.huge{color:blue}', { decodedBytes: 8 * 1024 * 1024 });
  const r = f.create();
  assert.match(await r.stylesheet(absolute('0')), /\.item0/);
  assert.ok(f.reads.length <= 17);
  const wide = await r.stylesheet(absolute('wide'));
  assert.equal(wide.match(/\.a\s*\{/g)?.length, 128);
  assert.match(wide, /\.wide/);
  assert.doesNotMatch(await r.stylesheet(absolute('big')), /\.huge/);
  assert.ok(!f.reads.includes(huge), 'root bytes count against the budget before child reads');
  assert.match(await r.stylesheet(absolute('a')), /\.a/);
  const warnings = [...r.warnings].join(' ');
  for (const reason of [/depth/i, /count/i, /byte/i]) assert.match(warnings, reason);
});

test('08 missing, ambiguous, wrong-profile, wrong-kind and unreadable imports stay offline with redacted diagnostics', async () => {
  const f = fixture();
  f.add('root', `@import 'missing?private=secret'; @import 'mobile'; @import 'amb'; @import 'script'; @import 'bad'; @import 'ok'; .root{color:red}`);
  f.add('mobile', '.mobile{color:red}', { observedIn: ['mobile'] });
  f.add('amb', '.one{color:red}');
  f.add('amb', '.two{color:red}');
  f.add('script', '.script{color:red}', { resourceType: 'script' });
  f.bodies.delete(f.add('bad', '.bad{color:blue}'));
  f.add('ok', '.ok{color:blue}');
  const r = f.create();
  const css = await r.stylesheet(absolute('root'));
  assert.deepEqual(css.match(/\.\w+/g), ['.ok', '.root']);
  assert.doesNotMatch(css, /@import|secret/);
  const warnings = [...r.warnings].join(' ');
  for (const reason of [/missing/i, /ambiguous/i, /unsupported/i, /read/i]) assert.match(warnings, reason);
  assert.doesNotMatch(warnings, /secret|fixture\.invalid/);
});

test('09 malformed, late and nested imports cannot leak into output or hide siblings', async () => {
  const f = fixture();
  f.add('root', `@import 'bad'; .ok{color:red} @import 'late'; @media screen{@IMPORT 'nested'; .inside{color:red}}`);
  f.add('bad', `@import ; .kept{color:green}`);
  const r = f.create();
  const css = await r.stylesheet(absolute('root'));
  assert.deepEqual(css.match(/\.\w+/g), ['.kept', '.ok', '.inside']);
  assert.doesNotMatch(css, /@import/i);
  assert.match([...r.warnings].join(' '), /invalid|parse/i);
});

test('10 raster and font MIME aliases and folded base64 remain local; active types stay excluded', () => {
  const f = fixture();
  const font = f.add('font', 'abc', { resourceType: 'font', contentType: 'application/font-woff2; charset=binary' });
  const r = f.create();
  assert.equal(r.local('font', base), `/assets/${font}.woff2`);
  assert.equal(r.local('data:image/png;base64,QU\nJD', base), 'data:image/png;base64,QUJD');
  assert.equal(r.local('data:application/font-woff;base64,QUJD', base), 'data:application/font-woff;base64,QUJD');
  for (const type of ['text/html', 'image/svg+xml', 'application/javascript', 'video/mp4']) {
    assert.equal(r.local(`data:${type};base64,QUJD`, base), undefined);
  }
  assert.equal(r.files.size, 1);
});
