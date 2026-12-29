import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, it } from 'node:test';
import { build } from 'esbuild';
import { parseFragment, type DefaultTreeAdapterTypes as Tree } from 'parse5';
import { chromium, type Browser, type Page } from 'playwright';
import { createControls } from '../src/reconstruct-controls.ts';

// Exercise the raw prop/skip contract separately from page splitting and resource rewriting.
function fixture(html: string) {
  const root = parseFragment(html);
  const nodes: Tree.Element[] = [];
  function collect(node: Tree.ChildNode) {
    if (!('tagName' in node)) return;
    nodes.push(node);
    node.childNodes.forEach(collect);
  }
  root.childNodes.forEach(collect);
  const controls = createControls(nodes, new Set(['More info']));
  function render(node: Tree.ChildNode): string {
    if (!('tagName' in node)) return 'value' in node ? `{${JSON.stringify(node.value)}}` : '';
    const { props, skip, usesPanels } = controls(node);
    assert.equal(usesPanels, props.some(p => p.includes('panels.')));
    assert.ok(!props.some(p => p.includes('ref=')));
    const attrs = node.attrs.filter(a => !skip.has(a.name)).map(({ name, value }) => {
      if (name === 'style') return `ref={el => { if (el) el.style.cssText = ${JSON.stringify(value)}; }}`;
      if (['disabled', 'hidden', 'inert', 'open'].includes(name)) return name;
      return `${name === 'tabindex' ? 'tabIndex' : name}={${JSON.stringify(value)}}`;
    });
    return `<${node.tagName} ${[...attrs, ...props].join(' ')}>${node.childNodes.map(render).join('')}</${node.tagName}>`;
  }
  return root.childNodes.map(render).join('');
}

let browser: Browser, page: Page, bundle: string;
const errors: string[] = [];
before(async () => {
  const jsx = fixture(`
    <div role="tablist">
      <div><button id="a" role="tab" aria-controls="alpha" aria-selected="true" tabindex="-1" data-state="active">A</button></div>
      <div><button id="b" role="tab" aria-controls="beta" aria-disabled="true">B</button></div>
      <div><button id="c" role="tab" aria-controls="gamma" aria-selected="true" tabindex="0" data-state="inactive">C</button></div>
    </div>
    <div id="alpha" role="tabpanel">Alpha</div><div id="beta" hidden>Beta</div><div id="gamma" hidden>Gamma</div>
    <div role="tablist" aria-orientation="vertical">
      <span role="tab" id="x" aria-controls="ex">X</span><span role="tab" id="y" aria-controls="why">Y</span>
    </div>
    <div id="ex" hidden>Ex</div><div id="why">Why</div>
    <button id="toggle" aria-controls="details" aria-expanded="false" data-state="closed">Toggle</button>
    <span id="also" role="button" aria-controls="details" aria-expanded="false">Also</span>
    <button id="off" aria-disabled="true" aria-controls="details" aria-expanded="false">Off</button>
    <div id="details" hidden inert aria-hidden="true" data-state="closed"><button id="inside">Inside</button></div>
    <button id="hover" aria-expanded="false" aria-controls="fly"><span>More info</span></button>
    <div id="fly" hidden><button id="item">Item</button></div>
    <button id="opener" aria-haspopup="dialog" aria-controls="modal">Open</button>
    <dialog id="modal" style="color:red" hidden><button id="close" aria-label="Close">×</button></dialog>
    <button id="odd" aria-controls="a&quot;}{x}" aria-expanded="false">Odd</button><div id="a&quot;}{x}" hidden>Odd panel</div>
    <button id="ambiguous" aria-controls="dup" aria-expanded="false">Ambiguous</button><div id="dup">1</div><div id="dup">2</div>
  `);
  const result = await build({ stdin: { contents: `
    import {createRoot} from 'react-dom/client';
    import {Controls, usePanels} from './templates/react/controls';
    function Fixture(){const panels = usePanels(); return <>${jsx}</>}
    createRoot(document.body).render(<Controls><Fixture /></Controls>);
  `, loader: 'tsx', resolveDir: process.cwd() }, bundle: true, write: false, jsx: 'automatic', logLevel: 'silent' });
  bundle = result.outputFiles[0]!.text;
  browser = await chromium.launch();
});
beforeEach(async () => {
  page = await browser.newPage({ offline: true });
  page.setDefaultTimeout(15_000);
  errors.length = 0;
  page.on('pageerror', error => errors.push(error.message));
  await page.addScriptTag({ content: bundle });
  await page.waitForSelector('#a');
});
afterEach(async () => {
  await page?.close();
  assert.deepEqual(errors, []);
});
after(async () => { await browser?.close(); });

it('11: quotes unusual IDs and ignores duplicate targets', async () => {
  assert.doesNotMatch(fixture(`<form><button aria-controls="p" aria-expanded="false">Send</button></form>
    <button aria-controls="p q" aria-expanded="false">Multiple</button><div id="p"></div><div id="q"></div>`), /panels\./);
  await page.click('#odd');
  assert.ok(await page.getByText('Odd panel').isVisible());
  await page.click('#ambiguous');
  assert.equal(await page.getAttribute('#ambiguous', 'aria-expanded'), 'false');
  assert.equal(await page.locator('[id=dup]:visible').count(), 2);
});

it('12: groups wrapped tabs by their nearest list and leaves other lists alone', async () => {
  await page.click('#c');
  assert.ok(await page.isHidden('#alpha'));
  assert.ok(await page.isVisible('#gamma'));
  assert.equal(await page.getAttribute('#a', 'data-state'), 'inactive');
  assert.ok(await page.isVisible('#why'));
});

it('13: normalizes conflicting selection and falls back to the visible panel', async () => {
  assert.deepEqual(await page.locator('[role=tab][aria-selected=true]').evaluateAll(t => t.map(el => el.id)), ['a', 'y']);
  assert.ok(await page.isHidden('#gamma'));
});

it('14: roves focus, skips disabled tabs and wraps', async () => {
  await page.press('#a', 'ArrowRight');
  assert.ok(await page.isVisible('#c:focus'));
  assert.equal(await page.getAttribute('#c', 'tabindex'), '0');
  assert.equal(await page.getAttribute('#a', 'tabindex'), '-1');
  await page.press('#c', 'ArrowRight');
  assert.ok(await page.isVisible('#a:focus'));
  await page.locator('#b').evaluate(el => (el as HTMLElement).click());
  assert.ok(await page.isHidden('#beta'));
});

it('15: vertical lists honor orientation, Home and End', async () => {
  await page.press('#y', 'ArrowLeft');
  assert.ok(await page.isVisible('#y:focus'));
  await page.keyboard.press('ArrowUp');
  assert.ok(await page.isVisible('#x:focus'));
  await page.keyboard.press('End');
  assert.ok(await page.isVisible('#y:focus'));
  await page.keyboard.press('Home');
  assert.ok(await page.isVisible('#ex'));
});

it('16: keeps hidden, inert, aria-hidden and captured state selectors in sync', async () => {
  await page.click('#toggle');
  assert.ok(await page.isVisible('#details:not([inert])[aria-hidden=false][data-state=open]'));
  assert.ok(await page.isVisible('#toggle[aria-expanded=true][data-state=open]'));
  await page.click('#toggle');
  assert.equal(await page.locator('#details[hidden][inert][aria-hidden=true][data-state=closed]').count(), 1);
});

it('17: exposes keyboard activation for custom buttons and respects aria-disabled', async () => {
  assert.equal(await page.getAttribute('#also', 'tabindex'), '0');
  await page.press('#also', 'Space');
  assert.ok(await page.isVisible('#details'));
  await page.press('#also', 'Enter');
  await page.locator('#off').evaluate(el => (el as HTMLElement).click());
  assert.ok(await page.isHidden('#details'));
});

it('18: Escape closes a shared disclosure and restores the actual opener', async () => {
  await page.click('#also');
  assert.equal(await page.getAttribute('#toggle', 'aria-expanded'), 'true');
  await page.press('#inside', 'Escape');
  assert.ok(await page.isHidden('#details'));
  assert.ok(await page.isVisible('#also:focus'));
});

it('19: recorded hover follows nested labels, transfers to the panel and dismisses on exit', async () => {
  await page.hover('#hover');
  await page.hover('#item');
  assert.ok(await page.isVisible('#fly'));
  await page.hover('#a');
  await page.waitForSelector('#fly', { state: 'hidden' });
});

it('20: native dialogs open modally, close via Escape or a close button, and reopen', async () => {
  await page.click('#opener');
  await page.waitForSelector('#modal:modal');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#opener[aria-expanded=false]:focus');
  await page.click('#opener');
  await page.click('#close');
  await page.waitForSelector('#modal', { state: 'hidden' });
  assert.ok(await page.isVisible('#opener:focus'));
});
