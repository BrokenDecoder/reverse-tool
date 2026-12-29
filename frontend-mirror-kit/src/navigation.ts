import type { Page, Request } from 'playwright';

const resources = new Set(['document', 'image', 'stylesheet', 'font', 'script', 'fetch', 'xhr']);

// Watch requests from before navigation, since deferred scripts can start work
// before DOMContentLoaded. A hanging endpoint should consume only one budget.
export async function navigateAndSettle(page: Page, url: string, timeout: number) {
  const pending = new Set<Request>();
  let activity = performance.now();
  const start = (request: Request) => {
    if (resources.has(request.resourceType())) {
      pending.add(request);
      activity = performance.now();
    }
  };
  const finish = (request: Request) => {
    if (pending.delete(request)) activity = performance.now();
  };
  page.on('request', start);
  page.on('requestfinished', finish);
  page.on('requestfailed', finish);
  try {
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
    activity = performance.now();
    const deadline = activity + 3000;
    while (performance.now() < deadline && (pending.size || performance.now() - activity < 500)) {
      await page.waitForTimeout(50);
    }
    return { response, pendingCount: pending.size };
  } finally {
    page.off('request', start);
    page.off('requestfinished', finish);
    page.off('requestfailed', finish);
  }
}

// Decode images the browser has already selected. Leave off-screen images
// that the browser has yet to request under native lazy-loading control.
export async function settleSelectedImages(page: Page) {
  await page.evaluate(async () => {
    const selected = Array.from(document.images).filter(img => img.currentSrc && img.naturalWidth > 0).slice(0, 256);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([Promise.allSettled(selected.map(img => img.decode())), new Promise<void>(done => {
        timer = setTimeout(done, 800);
      })]);
    } finally { clearTimeout(timer); }
  });
}
