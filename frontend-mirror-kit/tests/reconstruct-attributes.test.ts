import assert from 'node:assert/strict';
import { it } from 'node:test';
import { transformSync } from 'esbuild';
import { parseFragment, type DefaultTreeAdapterTypes as Tree } from 'parse5';
import { BlobStore } from '../src/blob-store.ts';
import { attributes, supported } from '../src/reconstruct-attributes.ts';
import { Resources } from '../src/reconstruct-resources.ts';

const url = 'https://fixture.test/page';
const base = 'https://fixture.test/img/';
const sha256 = 'a'.repeat(64);
const asset = `/assets/${sha256}.png`;
function props(source: string, skip: string[] = []) {
  const resources = new Resources([{
    id: 'icon', url: base + 'icon.png', finalUrl: base + 'icon.png', method: 'GET', status: 200,
    redirectChain: [], contentType: 'image/png', resourceType: 'image', discoverySource: 'fixture',
    sourceTier: 'exact source', sha256, hashVerified: true, decodedBytes: 1, blobPath: '',
    responseHeaders: {}, sourceMapAssetId: null,
  }], 'desktop', new BlobStore('.'));
  let el = parseFragment(source).childNodes[0] as Tree.Element;
  if (el.tagName === 'svg') el = el.childNodes[0] as Tree.Element;
  assert.ok(supported.has(el.tagName), el.tagName);
  const result = attributes(el, { base, url, paths: ['/page', '/about'], resources, skip: new Set(skip) });
  transformSync(`const element = <${el.tagName} ${result.join(' ')} />`, { loader: 'tsx' });
  return result;
}

it('21: preserves SVG paint server coordinates, units and transforms', () => {
  assert.deepEqual(props('<svg><radialGradient fx=".2" fy=".3" fr="1%" spreadMethod="reflect"/>'),
    ['fx=".2"', 'fy=".3"', 'fr="1%"', 'spreadMethod="reflect"']);
  assert.deepEqual(props('<svg><pattern patternUnits="userSpaceOnUse" patternTransform="rotate(30)"/>'),
    ['patternUnits="userSpaceOnUse"', 'patternTransform="rotate(30)"']);
  assert.deepEqual(props('<svg><mask maskContentUnits="objectBoundingBox"/>'), ['maskContentUnits="objectBoundingBox"']);
});

it('22: keeps SVG marker shapes, non-scaling outlines and text metrics', () => {
  assert.deepEqual(props('<svg><marker refX="2" markerWidth="5" orient="auto"/>'),
    ['refX="2"', 'markerWidth="5"', 'orient="auto"']);
  assert.deepEqual(props('<svg><path pathLength="1" vector-effect="non-scaling-stroke" marker-end="url(#tip)"/>'),
    ['pathLength="1"', 'vectorEffect="non-scaling-stroke"', 'markerEnd="url(#tip)"']);
  assert.deepEqual(props('<svg><text font-weight="600" text-anchor="middle" textLength="50"/>'),
    ['fontWeight="600"', 'textAnchor="middle"', 'textLength="50"']);
});

it('23: prefers SVG href over legacy xlink, confines paint and text references to fragments', () => {
  assert.deepEqual(props('<svg><use xlink:href="#old" href="#new"/>'), ['href="#new"']);
  assert.deepEqual(props('<svg><textPath xlink:href="#line" startOffset="10%"/>'), ['href="#line"', 'startOffset="10%"']);
  assert.deepEqual(props(`<svg><rect mask="url('#mask')" fill="url(#gradient)" stroke="rgb(1 2 3)"/>`),
    [`mask="url('#mask')"`, 'fill="url(#gradient)"', 'stroke="rgb(1 2 3)"']);
  assert.deepEqual(props('<svg><path fill="url(https://away.test/a)" stroke="u\\72l(//away.test)" clip-path="url(#a) url(//away.test)"/>'), []);
  assert.deepEqual(props('<svg><textPath href="https://away.test/line"/>'), []);
});

it('24: rewrites compact srcsets, preserves data commas, skips unavailable or invalid candidates', () => {
  const pixel = 'data:image/png;base64,AA==';
  assert.deepEqual(props(`<img srcset="icon.png .5x,${pixel} 1x,missing.png 2x,icon.png 3x, icon.png 0w">`),
    [`srcSet="${asset} .5x, ${pixel} 1x, ${asset} 3x"`]);
  assert.deepEqual(props('<source srcset="icon.png, icon.png 320w,icon.png 2x 2x">'), [`srcSet="${asset}, ${asset} 320w"`]);
});

it('25: preserves picture format selection and responsive image hints', () => {
  assert.deepEqual(props('<source type="image/avif" media="(width > 600px)" sizes="50vw" srcset="icon.png 600w">'),
    ['type="image/avif"', 'media={"(width > 600px)"}', 'sizes="50vw"', `srcSet="${asset} 600w"`]);
  assert.deepEqual(props('<img loading="lazy" decoding="async" fetchpriority="low" src="icon.png" onload="ignore()">'),
    ['loading="lazy"', 'decoding="async"', 'fetchPriority="low"', `src="${asset}"`]);
  assert.deepEqual(props('<source type="text/html" src="//away.test/">'), []);
});

it('26: preserves table layout and header associations', () => {
  assert.deepEqual(props('<table cellpadding="5" cellspacing="2" border="1">'), ['cellPadding="5"', 'cellSpacing="2"', 'border={1}']);
  assert.deepEqual(props('<col span="3">'), ['span={3}']);
  assert.deepEqual(props('<th scope="row" headers="prices" colspan="2" rowspan="0">'),
    ['scope="row"', 'headers="prices"', 'colSpan={2}', 'rowSpan={0}']);
});

it('27: restores list numbering with type and integer overrides', () => {
  assert.deepEqual(props('<ol type="I" start="5" reversed>'), ['type="I"', 'start={5}', 'reversed']);
  assert.deepEqual(props('<li value="-3">'), ['value={-3}']);
  assert.deepEqual(props('<li value="private">'), []);
});

it('28: keeps slot identifiers and machine-readable dates without general name passthrough', () => {
  assert.deepEqual(props('<slot name="caption">'), ['name="caption"']);
  assert.deepEqual(props('<time slot="caption" datetime="2026-01-01">'), ['slot="caption"', 'dateTime="2026-01-01"']);
  assert.deepEqual(props('<input name="caption" slot="private@example.test">'), []);
});

it('keeps native popovers and exclusive details groups', () => {
  assert.deepEqual(props('<div popover id="stock">Four left</div>'), ['popover="auto"', 'id="stock"']);
  assert.deepEqual(props('<button type="button" popovertarget="stock" popovertargetaction="SHOW">Stock</button>'),
    ['type="button"', 'popoverTarget="stock"', 'popoverTargetAction="show"']);
  assert.deepEqual(props('<details name="shipping-policy" open>Delivery</details>'), ['name="shipping-policy"', 'open']);
  assert.deepEqual(props('<details name="private@example.test" popover="other">'), []);
});

it('29: retains control sizes, constraints and types without input state or submission attributes', () => {
  assert.deepEqual(props('<input type="range" min="-1" max="1" step=".1" value=".3" checked name="quantity" onchange="ignore()">'),
    ['type="range"', 'min="-1"', 'max="1"', 'step=".1"']);
  assert.deepEqual(props('<textarea readonly rows="3" maxlength="40" minlength="2" wrap="hard" value="secret">'),
    ['readOnly', 'rows={3}', 'maxLength={40}', 'minLength={2}', 'wrap="hard"']);
  assert.deepEqual(props('<select multiple size="4" value="secret">'), ['multiple', 'size={4}']);
  assert.deepEqual(props('<option selected value="secret">'), []);
  assert.deepEqual(props('<input type="password" aria-valuetext="private" aria-private="secret" data-state="person@example.test">'),
    ['type="password"']);
  assert.deepEqual(props('<button type="button" formaction="//away.test" onclick="ignore()">'), ['type="button"']);
  assert.deepEqual(props('<form action="//away.test" method="post" onsubmit="ignore()">'), []);
});

it('30: keeps finite progress and meter readings, including zero and indeterminate progress', () => {
  assert.deepEqual(props('<progress value="0" max="10">'), ['value={0}', 'max={10}']);
  assert.deepEqual(props('<progress max="20">'), ['max={20}']);
  assert.deepEqual(props('<meter min="-1" low=".2" optimum="0.6" high=".8" max="1" value="5e-1">'),
    ['min={-1}', 'low={0.2}', 'optimum={0.6}', 'high={0.8}', 'max={1}', 'value={0.5}']);
  assert.deepEqual(props('<meter value="1e999" low="NaN" max="infinity">'), []);
});

it('honors original skip names, quotes JSX and limits links and inline CSS to local resources', () => {
  assert.deepEqual(props('<a href="/about#details" class="a" hidden aria-expanded="true" tabindex="0" title="A &amp; B">',
    ['class', 'hidden', 'aria-expanded', 'tabindex']), ['href="/about#details"', 'title={"A & B"}']);
  assert.deepEqual(props('<a href="https://away.test/about" target="_blank" ping="/about">'), []);
  assert.deepEqual(props('<a href="/other">'), []);
  const style = props('<p style="background: url(icon.png)" data-private="secret">');
  assert.equal(style.length, 1);
  assert.ok(style[0]?.startsWith('ref=') && style[0].includes(asset));
});
