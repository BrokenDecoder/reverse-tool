import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { BlobStore } from '../src/blob-store.ts';
import { extractSourceMaps, inferTypeScriptInterface, isVendorBundle, runWakaruUnpack, verifyJsParses } from '../src/pack-code.ts';
import { clusterDesignTokens, deduplicateSvgsAndPruneDom } from '../src/pack-tokens.ts';
import type { AssetRecord } from '../src/types.ts';
import { sanitizeRelativePath, scanSecrets } from '../src/utils.ts';

describe('AI Rebuild Pack helpers', () => {
  it('sanitizes source-map paths against traversal, drives, and Windows reserved names', () => {
    assert.equal(sanitizeRelativePath('../../etc/passwd'), null);
    assert.equal(sanitizeRelativePath('C:\\Windows\\System32\\cmd.exe'), null);
    assert.equal(sanitizeRelativePath('/abs/path.js'), null);
    assert.equal(sanitizeRelativePath('src/CON.js'), 'src/_CON.js');
    assert.equal(sanitizeRelativePath('webpack:///src/components/Card.tsx'), 'src/components/Card.tsx');
  });

  it('extracts public .map sourceContent and skips traversal entries', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mirror-pack-'));
    try {
      const store = new BlobStore(dir);
      const mapJson = JSON.stringify({
        version: 3,
        sources: ['src/App.tsx', '../../evil.js', 'C:/Windows/bad.js'],
        sourcesContent: ['export const App = () => <div>Hi</div>;', 'bad', 'bad'],
        mappings: '',
      });
      const stored = await store.put(Buffer.from(mapJson, 'utf8'));
      const mapAsset: AssetRecord = {
        id: 'm1', url: 'https://site.test/app.js.map', finalUrl: 'https://site.test/app.js.map',
        redirectChain: [], method: 'GET', status: 200, contentType: 'application/json',
        resourceType: 'sourcemap', discoverySource: 'test', sourceTier: 'compiled module',
        sha256: stored.sha256, hashVerified: true, decodedBytes: stored.decodedBytes,
        blobPath: stored.blobPath, responseHeaders: {}, sourceMapAssetId: null,
      };
      const files = await extractSourceMaps(dir, store, [mapAsset]);
      assert.equal(files.length, 1);
      assert.equal(files[0]!.sourceTier, 'exact source');
      assert.equal(files[0]!.parseOk, true);
      const content = await readFile(join(dir, files[0]!.outputPath), 'utf8');
      assert.ok(content.includes('export const App'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('deduplicates inline SVGs and strips scripts, styles, and tracking pixels', () => {
    const html = `<html><body>
      <script>alert(1)</script>
      <style>.a{color:red}</style>
      <img width="1" height="1" src="/track.gif" />
      <svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"></circle></svg>
      <svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"></circle></svg>
      <main>Hello</main>
    </body></html>`;
    const res = deduplicateSvgsAndPruneDom(html);
    assert.equal(res.svgs.length, 1);
    assert.ok(!res.semanticHtml.includes('<script'));
    assert.ok(!res.semanticHtml.includes('<style'));
    assert.ok(!res.semanticHtml.includes('track.gif'));
    assert.equal((res.semanticHtml.match(/data-svg-ref="svg-001"/g) ?? []).length, 2);
  });

  it('clusters near-identical computed colors and tracks roles', () => {
    const tokens = clusterDesignTokens([
      {
        tag: 'body', role: '', color: 'rgb(17, 24, 39)', backgroundColor: 'rgb(255, 255, 255)',
        borderColor: 'rgba(0, 0, 0, 0)', fontFamily: 'Inter', fontSize: '16px', fontWeight: '400',
        lineHeight: '24px', letterSpacing: 'normal', borderRadius: '0px', boxShadow: 'none', padding: '0px', maxWidth: 'none',
      },
      {
        tag: 'h1', role: '', color: 'rgb(18, 25, 40)', backgroundColor: 'transparent',
        borderColor: 'rgba(0, 0, 0, 0)', fontFamily: 'Inter', fontSize: '32px', fontWeight: '700',
        lineHeight: '40px', letterSpacing: '-0.02em', borderRadius: '8px', boxShadow: 'none', padding: '0px', maxWidth: '1200px',
      },
    ]);
    assert.equal(tokens.colors.length, 2);
    assert.equal(tokens.colors[0]!.count, 2);
    assert.ok(tokens.fontFamilies[0]!.value === 'Inter');
  });

  it('verifies JS syntax via esbuild parse gate and infers TypeScript interfaces', async () => {
    assert.equal(await verifyJsParses('export const x = 1;'), true);
    assert.equal(await verifyJsParses('export const x = {'), false);
    const ts = inferTypeScriptInterface('CatalogResponse', { items: [{ id: 1, title: 'A' }], total: 1 });
    assert.ok(ts.includes('export interface CatalogResponse'));
    assert.ok(ts.includes('total: number;'));
  });

  it('detects and redacts hardcoded secret patterns', () => {
    const findings = scanSecrets('const k = "AKIAIOSFODNN7EXAMPLE";', 'https://site.test/app.js');
    assert.equal(findings.length, 1);
    assert.equal(findings[0]!.rule, 'aws-access-key');
    assert.ok(!findings[0]!.redactedPreview.includes('IOSFODNN7'));
  });

  it('filters vendor and oversized bundles while keeping app modules', () => {
    assert.equal(isVendorBundle('https://site.test/assets/vendor-abc123.js', 'export const x = 1;', 100), true);
    assert.equal(isVendorBundle('https://site.test/assets/react-dom.production.min.js', '', 100), true);
    assert.equal(isVendorBundle('https://site.test/assets/huge.js', 'export const a = 1;', 2 * 1024 * 1024), true);
    assert.equal(
      isVendorBundle('https://site.test/assets/chunk-99.js', '/** @license React v19 */\nvar x=1;', 80 * 1024),
      true,
    );
    assert.equal(isVendorBundle('https://site.test/assets/app.mjs', 'export const app = () => 1;', 1200), false);
  });

  it('unpacks a webpack-style bundle with wakaru and verifies emitted modules parse cleanly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mirror-wakaru-'));
    try {
      const store = new BlobStore(dir);
      const webpackBundle = `(()=>{var t={10:t=>{t.exports={greet:function(n){return"hi "+n}}},20:(t,e,r)=>{var o=r(10);console.log(o.greet("world"))}};var e={};function r(o){var n=e[o];if(void 0!==n)return n.exports;var a=e[o]={exports:{}};return t[o](a,a.exports,r),a.exports}r(20)})();`;
      const stored = await store.put(Buffer.from(webpackBundle, 'utf8'));
      const res = await runWakaruUnpack(
        join(dir, stored.blobPath),
        join(dir, 'unbundled', 'wakaru', 'asset-0001'),
        'https://site.test/bundle.js',
        dir,
      );
      assert.ok(res.files.length >= 1, 'wakaru should emit at least one unpacked/decompiled module');
      assert.equal(res.rejected.length, 0);
      assert.ok(res.files.every((f) => f.sourceTier === 'compiled module' && f.parseOk));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
