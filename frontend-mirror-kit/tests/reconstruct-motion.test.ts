import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import { captureMotion, prepareMotion, type MotionEvidence } from '../src/reconstruct-motion.ts';
import type { MotionRecord, playMotion } from '../templates/react/motion.ts';

declare const motion: { playMotion: typeof playMotion };
declare global { interface Window { stopMotion: () => void } }

let browser: Browser, evidence: MotionEvidence, script: string;
const body = '<main><div id="hero:1"></div><span></span><span></span></main>';
before(async () => {
  browser = await chromium.launch();
  const page = await browser.newPage();
  await page.setContent(`<!doctype html><style>@keyframes flash { to { color:red } }
    main { animation: flash 2s infinite; transition: opacity 30s }</style>${body}`);
  await page.evaluate(() => {
    const main = document.querySelector('main')!;
    void main.offsetWidth;
    main.style.opacity = '.5';
    const paused = main.children[0]!.animate([{opacity: 0}, {opacity: 1, offset: .5, easing: 'ease-in'}, {opacity: 0}],
      {duration: 1000, delay: 100, endDelay: 40, iterations: 3, direction: 'alternate', fill: 'both'});
    paused.pause();
    paused.currentTime = 350;
    paused.playbackRate = -2;
    main.lastElementChild!.animate([{transform:'translateX(0px)'}, {transform:'translateX(42px)'}],
      { duration: 3000, iterations: Infinity, composite: 'add', easing: 'ease-out' });
  });
  assert.equal(await page.evaluate(() => document.getAnimations().length), 4);
  evidence = await captureMotion(page);
  await page.close();
  const built = await build({ entryPoints: ['templates/react/motion.ts'], bundle: true, write: false,
    format: 'iife', globalName: 'motion', platform: 'browser' });
  script = built.outputFiles[0]!.text;
});
after(async () => browser?.close());

async function mount(page: Page, html = body, records: MotionRecord[] = prepareMotion(evidence).animations) {
  await page.setContent(`<!doctype html>${html}`);
  await page.addScriptTag({ content: script });
  await page.evaluate(items => { window.stopMotion = motion.playMotion(items); }, records);
}

it('31 captures only script-created effects alongside CSS transitions and animations', () => {
  assert.equal(evidence.animations.length, 2);
  assert.deepEqual(prepareMotion(evidence).warnings, []);
  assert.deepEqual(prepareMotion(undefined), { animations: [], warnings: [] });
});

it('32 preserves computed offsets, easing, composition and infinite iterations through JSON', () => {
  const { animations } = prepareMotion(JSON.parse(JSON.stringify(evidence)));
  assert.deepEqual(animations, evidence.animations);
  assert.deepEqual(animations[0]!.keyframes.map(frame => frame.offset), [0, .5, 1]);
  assert.equal(animations[0]!.keyframes[1]!.easing, 'ease-in');
  assert.equal(animations[1]!.timing.iterations, 'infinite');
  assert.equal(animations[1]!.timing.composite, 'add');
});

it('33 restores a unique ID after reparenting, paused phase, rate and timing', async t => {
  const page = await browser.newPage(); t.after(() => page.close());
  await mount(page, '<section><div id="hero:1"></div></section>');
  const actual = await page.evaluate(() => {
    const [a] = document.getAnimations();
    const timing = a!.effect!.getTiming();
    return [a!.playState, a!.playbackRate, a!.currentTime, timing.delay, timing.endDelay, timing.fill,
      timing.direction, timing.iterations, getComputedStyle(document.querySelector('div')!).opacity];
  });
  assert.deepEqual(actual, ['paused', -2, 350, 100, 40, 'both', 'alternate', 3, '0.5']);
});

it('34 replays an unlabelled sibling at the right path and advances it', async t => {
  const page = await browser.newPage(); t.after(() => page.close());
  await mount(page);
  await page.waitForFunction(() => Number(document.querySelector('span:last-child')!.getAnimations()[0]?.currentTime) > 50,
    undefined, { timeout: 3000 });
  assert.deepEqual(await page.evaluate(() => {
    const a = document.querySelector('span:last-child')!.getAnimations()[0]!;
    return [document.querySelector('span')!.getAnimations().length, a.playState,
      a.effect!.getTiming().iterations === Infinity, a.effect!.getTiming().easing];
  }), [0, 'running', true, 'ease-out']);
});

it('35 rejects duplicate IDs, pseudo-elements, unknown targets and changed sibling counts', async t => {
  const page = await browser.newPage(); t.after(() => page.close());
  await mount(page, body.replace('</main>', '<div id="hero:1"></div><span></span></main>'));
  assert.equal(await page.evaluate(() => document.getAnimations().length), 0);
  await page.evaluate(() => {
    document.querySelector('div')!.animate([{opacity: 0}], 30000);
    document.querySelector('main')!.animate([{opacity: 0}], { duration: 30000, pseudoElement: '::before' });
  });
  const ambiguous = await captureMotion(page);
  assert.deepEqual(ambiguous.animations, []);
  assert.equal(ambiguous.skipped, 2);
  const bad = { ...evidence.animations[0], target: 'body *' };
  assert.equal(prepareMotion({ animations: [bad] }).animations.length, 0);
});

it('36 filters CSS resources, escaped functions, custom properties and executable strings', () => {
  const original = evidence.animations[0]!;
  for (const property of [{filter:'url(#x)'}, {fill:'u\\72l(x)'}, {backgroundImage:'image-set("x" 1x)'},
    {opacity:'expression(alert(1))'}, {transform:'var(--image)'}, {'--x':'javascript:evil'}, {color:'</script>'}]) {
    const record = { ...original, keyframes: original.keyframes.map(frame => ({ ...frame, ...property })) };
    const result = prepareMotion({ animations: [record, original] });
    assert.ok(result.warnings.length);
    assert.deepEqual(result.animations.at(-1), original);
    assert.doesNotMatch(JSON.stringify(result), /url|\\\\|image-set|expression|var\(|javascript|script/i);
  }
});

it('37 rejects malformed timing and unordered frames without losing valid neighbours', () => {
  const a = evidence.animations[0]!;
  const result = prepareMotion({animations: [null, {}, {...a, playbackRate: Infinity}, {...a, currentTime: NaN},
    {...a, timing: {...a.timing, duration: -1}}, {...a, timing: {...a.timing, easing: 'url(x)'}},
    {...a, keyframes: [...a.keyframes].reverse()}, a]});
  assert.deepEqual(result.animations, [a]);
  assert.ok(result.warnings.length);
});

it('38 bounds both live capture and imported evidence, skipping oversized effects whole', async t => {
  const page = await browser.newPage(); t.after(() => page.close());
  await page.setContent('<div id="x"></div>');
  await page.evaluate(() => {
    const el = document.querySelector('div')!;
    el.animate(Array.from({ length: 500 }, () => ({ opacity: .2 })), 30000);
    for (let i = 0; i < 200; i++) el.animate([{opacity:0}, {opacity:1}], 30000);
  });
  const sample = await captureMotion(page);
  assert.ok(sample.animations.length > 0 && sample.animations.length <= 64);
  assert.ok(sample.animations.every(a => a.keyframes.length === 2));
  assert.ok(prepareMotion(sample).warnings.length);
  assert.ok(prepareMotion({ animations: Array(200).fill(evidence.animations[0]) }).animations.length <= 64);
});

it('39 honours initial and live reduced-motion changes without requiring remount', async t => {
  const page = await browser.newPage({ reducedMotion: 'reduce' }); t.after(() => page.close());
  await mount(page);
  assert.equal(await page.evaluate(() => document.getAnimations().length), 0);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.waitForFunction(() => document.getAnimations().length === 2, undefined, { timeout: 3000 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.waitForFunction(() => document.getAnimations().length === 0, undefined, { timeout: 3000 });
});

it('40 isolates invalid effects and cancels only owned animations on repeated cleanup', async t => {
  const page = await browser.newPage(); t.after(() => page.close());
  const a = evidence.animations[0]!;
  await mount(page, body, [{ ...a, timing: { ...a.timing, easing: 'invalid' } }, a]);
  assert.deepEqual(await page.evaluate(() => {
    const other = document.querySelector('div')!.animate([{opacity:1}], 30000);
    const count = document.getAnimations().length;
    window.stopMotion(); window.stopMotion();
    return [count, document.getAnimations().length, document.getAnimations()[0] === other];
  }), [2, 1, true]);
});
