import type { ElementHandle, Page } from 'playwright';
import type { InteractionRecord } from './types.ts';
import { moveAndSettle } from './scroll.ts';

// Only use selectors from this allowlist. Captured pages and saved records
// supply labels, never executable Playwright selectors or arbitrary key names.
const controls = [
  '[role="tab"]', 'details > summary', 'button', '[role="button"]', '[role="slider"]',
  '[aria-roledescription="carousel" i]', '[aria-expanded="false"]', '[aria-describedby]',
].join(',');

type Action = 'hover' | 'click' | 'tap' | 'swipe' | 'arrow';
interface Choice { action: Action; label: string; selector: string; index: number; priority: number }

async function nextControl(page: Page, touch: boolean, tried: Set<string>, expected?: InteractionRecord) {
  // Keep the element and metadata from the same DOM snapshot. A rerender
  // between lookup and dispatch must not retarget the action to another node.
  const nodes = await page.evaluateHandle(css => Array.from(document.querySelectorAll<HTMLElement>(css)).slice(0, 400), controls);
  try {
    const choices = await nodes.evaluate((items, mobile) => {
      const out: Choice[] = [];
      const counts = new Map<string, number>();
      const modal = document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]:not([hidden])');
      for (const [index, el] of items.entries()) {
        if (modal && modal.checkVisibility() && !modal.contains(el)) continue;
        if (el.closest('form, a[href], [form], [inert], [aria-hidden="true"], [aria-disabled="true"], [contenteditable]') ||
            el.matches(':disabled, input, textarea, select, [download]') || el.isContentEditable ||
            !el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || !el.getClientRects().length) continue;
        const name = el.getAttribute('aria-label') || el.title;
        const text = (el.textContent ?? '').trim().replace(/\s+/g, ' ');
        const label = (name || text || el.localName).trim().slice(0, 80);
        if (/\b(?:log ?out|sign ?out|delete|remove|submit|purchase|buy|checkout|pay|send|save|subscribe|confirm|register|order|publish)\b/i.test(`${name} ${text} ${el.title}`)) continue;
        const carousel = el.closest('[aria-roledescription="carousel" i]');
        const dialog = el.closest('dialog[open], [role="dialog"]');
        const nav = el.closest('nav, [role="navigation"], header');
        const popup = el.matches('[aria-haspopup="menu"], [aria-haspopup="true"], [aria-haspopup="dialog"], [popovertarget]');
        const toggle = el.matches('[aria-expanded="false"], [role="tab"], details > summary') || popup;
        const advance = carousel && /^(next|previous|prev)( slide| item)?$/i.test(label);
        const close = dialog && /^(close|dismiss)( dialog| modal)?$/i.test(label);
        let action: Action;
        if (!mobile && (el.hasAttribute('aria-describedby') ||
            (nav && el.matches('[aria-expanded="false"]:not([aria-haspopup])')))) action = 'hover';
        else if (mobile && carousel === el && el.clientWidth > 80 && el.scrollWidth > el.clientWidth) action = 'swipe';
        else if (carousel && el.matches('[role="slider"]')) action = 'arrow';
        else if (toggle || advance || close) action = mobile ? 'tap' : 'click';
        else continue;
        const key = JSON.stringify([action, el.localName, el.getAttribute('role'), label]);
        const ordinal = counts.get(key) ?? 0;
        counts.set(key, ordinal + 1);
        const selector = `control:${ordinal}:${key}`;
        out.push({ index, selector, action, label, priority: dialog ? 0 : el.closest('[role="menu"]') ? 1 : 2 });
      }
      return out.sort((a, b) => a.priority - b.priority);
    }, touch);
    const choice = choices.find(c => !tried.has(c.selector) && (!expected ||
      (expected.selector === c.selector && expected.action === c.action && expected.label === c.label)));
    if (!choice) return;
    const element = await nodes.evaluateHandle((items, i) => items[i]!, choice.index);
    return { ...choice, element };
  } finally {
    await nodes.dispose();
  }
}

async function swipe(page: Page, element: ElementHandle<HTMLElement>) {
  await element.scrollIntoViewIfNeeded({ timeout: 1200 });
  const line = await element.evaluate(el => {
    const rect = el.getBoundingClientRect();
    const left = Math.max(0, rect.left), right = Math.min(innerWidth, rect.right);
    const y = (Math.max(rect.top, 0) + Math.min(rect.bottom, innerHeight)) / 2;
    const start = getComputedStyle(el).direction === 'rtl' ? left : right;
    const dx = (start === left ? 1 : -1) * (right - left);
    const x = start + dx * 0.15;
    if (right - left < 80 || !el.contains(document.elementFromPoint(x, y))) return null;
    return { x, y, dx: dx * 0.7 };
  });
  if (!line) throw new Error('Carousel is obscured');
  const cdp = await page.context().newCDPSession(page);
  try {
    for (let i = 0; i <= 12; i++) {
      await cdp.send('Input.dispatchTouchEvent', { type: i ? 'touchMove' : 'touchStart',
        touchPoints: [{ x: line.x + line.dx * i / 12, y: line.y }] });
      await page.waitForTimeout(20);
    }
    await page.waitForTimeout(150);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } finally {
    await cdp.detach();
  }
}

export async function exploreControls(page: Page, budget: number, expected: readonly InteractionRecord[] | undefined,
  snapshot: () => Promise<Pick<InteractionRecord, 'beforeUrl'> & { complete(): Promise<Pick<InteractionRecord, 'afterUrl' | 'triggeredUrls' | 'stateDiff'>> }>,
  save?: (index: number) => Promise<string | undefined>) {
  const touch = await page.evaluate(() => navigator.maxTouchPoints > 0);
  const tried = new Set<string>();
  const records: InteractionRecord[] = [];
  const grace = { remainingMs: 3000 };
  const origin = new URL(page.url()).origin;
  while (records.length < budget && tried.size < budget + 4 && new URL(page.url()).origin === origin) {
    const reference = expected?.[records.length];
    if (expected && !reference) break;
    const choice = await nextControl(page, touch, tried, reference);
    if (!choice) break;
    const { element, action, label, selector } = choice;
    tried.add(selector);
    const before = await snapshot();
    const options = { timeout: 1200 };
    try {
      const settled = await moveAndSettle(page, async () => {
        switch (action) {
          case 'hover': return element.hover(options);
          case 'tap': return element.tap(options);
          case 'click': return element.click(options);
          case 'arrow': return element.press('ArrowRight', options);
          case 'swipe': return swipe(page, element);
        }
      }, action === 'hover' || action === 'swipe' ? 500 : 240, grace);
      if (!settled) throw new Error(`Interaction requests timed out: ${label}`);
    } catch (error) {
      if (expected || !(error instanceof Error) || error.name !== 'TimeoutError') throw error;
      continue;
    } finally {
      await element.dispose();
    }
    const result = await before.complete();
    const screenshot = await save?.(records.length);
    records.push({ action, selector, label, beforeUrl: before.beforeUrl, ...result, screenshot });
    if (result.afterUrl !== before.beforeUrl) break;
  }
  return records;
}
