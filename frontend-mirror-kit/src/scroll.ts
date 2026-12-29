import { errors, type Page, type Request } from 'playwright';
import { documentRoots } from './embedded.ts';

// Track only work started during this scroll. Long-lived requests elsewhere on
// the page should not force every step to wait for global network idle.
export async function moveAndSettle(page: Page, move: () => Promise<void>, minimumMs: number, grace: { remainingMs: number }) {
  const pending = new Set<Request>();
  let lastCompletion = -Infinity;
  const started = (req: Request) => {
    if (['fetch', 'xhr', 'image', 'script', 'stylesheet', 'font'].includes(req.resourceType())) pending.add(req);
  };
  const finished = (req: Request) => {
    if (pending.delete(req)) lastCompletion = performance.now();
  };
  page.on('request', started);
  page.on('requestfinished', finished);
  page.on('requestfailed', finished);
  try {
    await move();
    const normalDeadline = performance.now() + 2000;
    const deadline = normalDeadline + grace.remainingMs;
    await page.waitForTimeout(minimumMs);
    // Allow the response handler to update the DOM or start a follow-up fetch.
    while ((pending.size || performance.now() - lastCompletion < 80) && performance.now() < deadline) {
      await page.waitForTimeout(50);
    }
    // Share extra time across the sweep so one slow batch can finish without
    // multiplying the worst-case wait by the number of scrolling steps.
    grace.remainingMs = Math.max(0, grace.remainingMs - Math.max(0, performance.now() - normalDeadline));
    return pending.size === 0 && performance.now() - lastCompletion >= 80;
  } finally {
    page.off('request', started);
    page.off('requestfinished', finished);
    page.off('requestfailed', finished);
  }
}

export async function performSafeScrollSweep(page: Page, maxSteps: number, onStep?: () => Promise<void>) {
  const grace = { remainingMs: 3000 };
  const atBottom = () => page.evaluate(() => {
    const root = document.scrollingElement ?? document.documentElement;
    return root.scrollHeight - root.clientHeight - root.scrollTop <= 1;
  });
  let steps = 0;
  let reachedBottom = await atBottom();
  let timedOut = false;
  while (steps < maxSteps && !reachedBottom) {
    const settled = await moveAndSettle(page, async () => {
      await page.evaluate(() => window.scrollBy({ top: Math.max(1, Math.round(innerHeight * 0.75)), behavior: 'instant' }));
      // Give feeds extra time to start requests at the previous bottom.
      if (await atBottom()) await page.waitForTimeout(200);
    }, 120, grace);
    timedOut ||= !settled;
    steps++;
    await onStep?.();
    reachedBottom = await atBottom();
  }
  if (maxSteps > 0) {
    await page.evaluate(() => window.scrollTo({ top: 0, left: 0, behavior: 'instant' }));
    await page.waitForTimeout(150);
  }
  return { steps, reachedBottom, timedOut };
}

interface VerticalSample {
  panel: number;
  top: number;
  height: number;
  text: string;
  textTruncated: boolean;
}

export interface PanelSample extends VerticalSample {
  axis: 'x' | 'y';
  left: number;
  width: number;
}

export interface PanelEvidence {
  timedOutPanels?: number[];
  version?: 2;
  budget: number;
  panelCount: number;
  unfinished: number;
  // Captures before version 2 contain vertical offsets only.
  samples: (VerticalSample & Partial<PanelSample> & { screenshot: string })[];
}

export function validatePanelBudget(steps: number) {
  if (!Number.isSafeInteger(steps) || steps < 0 || steps > 48) throw new RangeError('Invalid maxPanelSteps (expected 0–48)');
  return steps;
}

export async function capturePanelImage(shoot: () => Promise<Buffer>): Promise<Buffer | undefined> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try { return await shoot(); }
    catch (error) { if (!(error instanceof errors.TimeoutError)) throw error; }
  }
  return undefined;
}

export async function sweepPanels(page: Page, budget: number,
  onSample: (sample: PanelSample, image: Buffer) => Promise<void>, includeEmbedded = true) {
  validatePanelBudget(budget);
  const grace = { remainingMs: 3000 };
  // Keep references in the page. Avoid adding attributes that could alter CSS,
  // and restore ancestor offsets changed by scrolling a panel into view.
  const documents = await documentRoots(page, includeEmbedded);
  const state = await documents.evaluateHandle(({ roots }, extended) => {
    const panels: { node: HTMLElement; surface: Element; horizontal: boolean; direction: number }[] = [];
    const offsets = new Map<Element, [number, number]>();
    for (const { root, host } of roots) {
      const doc = root.nodeType === Node.DOCUMENT_NODE ? root as Document : null;
      for (const node of root.querySelectorAll<HTMLElement>(host ? '*' : 'body *')) {
        const frameRoot = doc && host && node === doc.scrollingElement;
        if (node.namespaceURI !== 'http://www.w3.org/1999/xhtml' || node === document.scrollingElement ||
            node.clientHeight < 32 || node.clientWidth < 32 || node.matches('input,textarea,select') || node.isContentEditable) continue;
        const y = node.scrollHeight > node.clientHeight + 1;
        const x = extended && node.scrollWidth > node.clientWidth + 1;
        if (!x && !y) continue;
        const css = getComputedStyle(node);
        if (css.visibility !== 'visible' || !node.checkVisibility({ opacityProperty: true })) continue;
        const scrollable = frameRoot ? ['auto', 'scroll', 'visible'] : ['auto', 'scroll'];
        const surface = frameRoot ? host : node;
        if (y && scrollable.includes(css.overflowY)) panels.push({ node, surface, horizontal: false, direction: 1 });
        if (x && scrollable.includes(css.overflowX)) panels.push({ node, surface, horizontal: true, direction: css.direction === 'rtl' ? -1 : 1 });
      }
    }
    for (const { node } of panels.slice(0, 8)) {
      let p: Element | null = node;
      while (p && !offsets.has(p)) {
        offsets.set(p, [p.scrollLeft, p.scrollTop]);
        p = p.parentElement ?? (p.getRootNode() as ShadowRoot).host ?? p.ownerDocument.defaultView?.frameElement ?? null;
      }
    }
    return { panels, offsets };
  }, includeEmbedded).finally(() => documents.dispose());
  let steps = 0;
  let completed = 0;
  const timedOutPanels: number[] = [];
  try {
    const panelCount = await state.evaluate(s => s.panels.length);
    for (let i = 0; i < Math.min(8, panelCount) && steps < budget; i++) {
      const entry = await state.evaluateHandle((s, index) => s.panels[index]!, i);
      const panel = await entry.evaluateHandle(p => p.surface);
      try {
        let settled = await moveAndSettle(page, () => entry.evaluate(({ node, surface, horizontal }) => {
          surface.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
          node.scrollTo(horizontal ? { left: 0, behavior: 'instant' } : { top: 0, behavior: 'instant' });
        }), 120, grace);
        while (steps < budget) {
          const before = await entry.evaluate(({ node, horizontal }) => horizontal ? Math.abs(node.scrollLeft) : node.scrollTop);
          const done = await moveAndSettle(page, () => entry.evaluate(({ node, horizontal, direction }) => {
            const delta = Math.round((horizontal ? node.clientWidth : node.clientHeight) * 0.75) * direction;
            node.scrollBy(horizontal ? { left: delta, behavior: 'instant' } : { top: delta, behavior: 'instant' });
          }), 180, grace);
          settled &&= done;
          steps++;
          const sample = await entry.evaluate(({ node: el, horizontal, surface }) => {
            if (!el.isConnected || !surface.isConnected || !el.clientHeight || !el.clientWidth) return null;
            const text = el.innerText;
            const position = horizontal ? Math.abs(el.scrollLeft) : el.scrollTop;
            const end = horizontal ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight;
            return { top: el.scrollTop, height: el.scrollHeight, position, end,
              axis: horizontal ? 'x' as const : 'y' as const, left: el.scrollLeft, width: el.scrollWidth,
              text: text.slice(0, 8192), textTruncated: text.length > 8192 };
          });
          if (!sample) break;
          const { position, end, ...fields } = sample;
          let image: Buffer | undefined;
          try {
            image = await capturePanelImage(() => panel.screenshot({ animations: 'disabled', timeout: 4000 }));
          } catch (error) {
            // A component may replace its container while Playwright waits for it to stabilize.
            if (await panel.evaluate(el => !el.isConnected || !el.clientHeight || !el.clientWidth)) break;
            throw error;
          }
          if (!image) {
            timedOutPanels.push(i + 1);
            break;
          }
          await onSample({ panel: i + 1, ...fields }, image);
          if (end - position <= 1) {
            if (settled) completed++;
            break;
          }
          if (position <= before) break;
        }
      } finally {
        await panel.dispose();
        await entry.dispose();
        await state.evaluate(s => {
          for (const [node, [left, top]] of s.offsets) {
            if (node.scrollTop !== top || node.scrollLeft !== left) node.scrollTo({ top, left, behavior: 'instant' });
          }
        });
        await page.waitForTimeout(150);
      }
    }
    return { panelCount, unfinished: panelCount - completed, ...(timedOutPanels.length && { timedOutPanels }) };
  } finally {
    await state.dispose();
  }
}
