import assert from 'node:assert/strict';
import { it } from 'node:test';
import { BlobStore } from '../src/blob-store.ts';
import { compilePage, Components } from '../src/reconstruct-jsx.ts';
import { Resources } from '../src/reconstruct-resources.ts';
import type { AssetRecord } from '../src/types.ts';

const source = '<html><head><style>h1{color:red}</style><style>main{color:red}</style></head><body data-density="compact"><main><h1>Shop</h1></main></body></html>';
const url = 'https://local.test/';

it('uses live stylesheet contents and preserves their order, media conditions and disabled state', async () => {
  const resources = new Resources([], 'desktop', new BlobStore('.'));
  const result = await compilePage({ source, url, paths: ['/'], resources, components: new Components(),
    bindings: new Map(), hoverLabels: new Set(), presentation: { truncated: false, sheets: [
      { index: 0, css: '', media: '' },
      { index: 1, css: 'main{margin:20px}', media: '(width > 800px)' },
      { index: -1, css: 'main{margin:10px}', media: '' },
    ], targets: [], images: [] } });
  assert.equal(result.body['data-density'], 'compact');
  assert.doesNotMatch(result.css, /red/);
  assert.match(result.css, /^@media[\s\S]+20px[\s\S]+10px/);
});

it('retains original DOM styles for older captures', async () => {
  const resources = new Resources([], 'desktop', new BlobStore('.'));
  const result = await compilePage({ source, url, paths: ['/'], resources, components: new Components(),
    bindings: new Map(), hoverLabels: new Set() });
  assert.match(result.css, /h1\s*\{\s*color: red/);
});

it('resolves temporary image URLs only to image bytes captured in the current profile', () => {
  const sha256 = 'a'.repeat(64);
  const asset: AssetRecord = { id: 'photo', url: url + 'photo', finalUrl: url + 'photo', method: 'GET', status: 200,
    redirectChain: [], contentType: 'image/png', resourceType: 'image', discoverySource: 'fixture',
    sourceTier: 'exact source', sha256, hashVerified: true, decodedBytes: 1, blobPath: '', observedIn: ['desktop'],
    responseHeaders: {}, sourceMapAssetId: null };
  const desktop = new Resources([asset], 'desktop', new BlobStore('.'));
  const mobile = new Resources([asset], 'mobile', new BlobStore('.'));
  for (const r of [desktop, mobile]) r.bindImage('blob:https://local.test/photo', sha256);
  desktop.bindImage('https://away.test/photo', sha256);
  assert.equal(desktop.local('blob:https://local.test/photo', url), `/assets/${sha256}.png`);
  assert.equal(desktop.local('blob:https://local.test/other', url), undefined);
  assert.equal(mobile.local('blob:https://local.test/photo', url), undefined);
  assert.equal(desktop.local('https://away.test/photo', url), undefined);
});
