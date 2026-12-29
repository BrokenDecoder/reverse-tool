import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { chromium, type Browser } from 'playwright';
import { captureEmbedded, collectPageLinks } from '../src/embedded.ts';
import { sweepPanels } from '../src/scroll.ts';

describe('embedded document boundaries', () => {
  let browser: Browser;
  before(async () => { browser = await chromium.launch(); });
  after(async () => browser.close());

  it('resolves nested links against their own base and skips closed roots and inaccessible frames', async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body:
      route.request().url() === 'https://site.test/' ? `<!doctype html><a href="/home">Home</a>
      <iframe src="/nested"></iframe><iframe src="https://other.test/"></iframe>
      <iframe sandbox srcdoc="<a href='/blocked'>Blocked</a>"></iframe>
      <x-closed></x-closed><script>document.querySelector('x-closed').attachShadow({mode:'closed'}).innerHTML='<a href="/closed">Closed</a>';</script>` :
      route.request().url() === 'https://site.test/nested' ? `<!doctype html><base href="/directory/"><a download href="download">File</a>
        <x-open></x-open><script>document.querySelector('x-open').attachShadow({mode:'open'}).innerHTML='<a href="item">Item</a>';</script>`
        : '<a href="https://site.test/foreign">External</a>',
    }));
    await page.goto('https://site.test/');
    assert.deepEqual(await collectPageLinks(page), ['https://site.test/home', 'https://site.test/directory/item']);
    const evidence = await captureEmbedded(page);
    assert.equal(evidence.inaccessibleFrames, 2);
    assert.deepEqual(evidence.roots.map(r => [r.parent, r.kind]), [[0, 'frame'], [1, 'shadow']]);
    assert.deepEqual(evidence.roots[1]?.links, ['/directory/item']);
  });

  it('caps root traversal and marks clipped text', async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    await page.setContent('<main></main>');
    await page.evaluate(() => {
      for (let i = 0; i < 35; i++) {
        const host = document.createElement('div');
        document.body.append(host);
        host.attachShadow({ mode: 'open' }).textContent = i === 0 ? 'z'.repeat(20000) : 'short';
      }
    });
    const evidence = await captureEmbedded(page);
    assert.equal(evidence.roots.length, 32);
    assert.equal(evidence.omittedRoots, 3);
    assert.equal(evidence.roots[0]?.truncated, true);
    assert.equal(evidence.roots[0]?.text.length, 16384);
  });

  it('scrolls a frame document and restores its offset; old baselines stay vertical and top-level', async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    await page.setContent(`<!doctype html><iframe height="120" srcdoc="<!doctype html><div style='height:200px'>Tall</div>"></iframe>
      <div style="width:100px;height:80px;overflow:auto"><div style="width:170px">Wide</div></div>`);
    const frame = page.frames()[1]!;
    await frame.evaluate(() => scrollTo(0, 30));
    assert.equal((await sweepPanels(page, 4, async () => assert.fail('legacy sweep'), false)).panelCount, 0);
    const axes: string[] = [];
    const result = await sweepPanels(page, 4, async s => { axes.push(s.axis); });
    assert.deepEqual(result, { panelCount: 2, unfinished: 0 });
    assert.deepEqual(axes, ['x', 'y', 'y']);
    assert.equal(await frame.evaluate(() => scrollY), 30);
  });
});
