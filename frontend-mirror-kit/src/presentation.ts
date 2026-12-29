import type { Page } from 'playwright';

// page.content() misses CSSOM mutations, constructed sheets and temporary
// image URLs. Keep separate evidence so raw HTML is still an exact snapshot.
export async function capturePresentation(page: Page) {
  return page.evaluate(async () => {
    let remaining = 2_000_000, truncated = false;
    const sheets: { index: number; css: string; media: string }[] = [];
    const sheetsWithIndex = Array.from(document.querySelectorAll('style'), (el, index) => [el.sheet, index] as const);
    for (const sheet of document.adoptedStyleSheets) if (!sheet.disabled) sheetsWithIndex.push([sheet, -1]);
    for (const [sheet, index] of sheetsWithIndex) {
      if (!(sheet instanceof CSSStyleSheet)) continue;
      if (sheets.length >= 256) { truncated = true; break; }
      try {
        const media = sheet.media.mediaText;
        let css = '';
        if (!sheet.disabled) for (const rule of sheet.cssRules) {
          css += rule.cssText + '\n';
          if (css.length + media.length > remaining) break;
        }
        if (css.length + media.length > remaining) { truncated = true; continue; }
        remaining -= css.length + media.length;
        sheets.push({ index, css, media });
      } catch { truncated = true; }
    }

    const targets = [];
    for (const el of document.querySelectorAll('header[id], nav[id], main[id], section[id], article[id], footer[id], h1[id], h2[id]')) {
      if (targets.length === 80) break;
      if (!/^[a-zA-Z][\w-]{0,63}$/.test(el.id) || document.querySelectorAll('#' + el.id).length !== 1 || !el.getClientRects().length) continue;
      const s = getComputedStyle(el);
      targets.push({ tag: el.localName, id: el.id, background: s.backgroundColor, color: s.color,
        padding: [s.paddingTop, s.paddingRight, s.paddingBottom, s.paddingLeft] });
    }
    const images: { url: string; hash: string }[] = [];
    const urls = new Set(Array.from(document.images, img => img.currentSrc).filter(url => url.startsWith('blob:')));
    let bytes = 16_000_000;
    for (const url of [...urls].slice(0, 32)) {
      if (new URL(url).origin !== location.origin || url.length > 512) continue;
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
        const size = Number(response.headers.get('content-length'));
        if (!(size > 0 && size <= bytes)) { await response.body?.cancel(); truncated = true; continue; }
        bytes -= size;
        const digest = await crypto.subtle.digest('SHA-256', await response.arrayBuffer());
        const hash = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2,'0')).join('');
        images.push({ url, hash });
      } catch { truncated = true; }
    }
    return { sheets, targets, images, truncated: truncated || urls.size > 32 };
  });
}

export type Presentation = Awaited<ReturnType<typeof capturePresentation>>;
