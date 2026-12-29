import { isDeepStrictEqual } from 'node:util';
import type { Page } from 'playwright';

// Use the browser's own document access rules, including opaque sandbox origins.
// Re-enumerate after scrolls: a framework can replace an entire subtree.
export function documentRoots(page: Page, includeEmbedded = true) {
  return page.evaluateHandle(include => {
    const roots: { root: Document | ShadowRoot; host: Element | null; parent: number }[] = [
      { root: document, host: null, parent: -1 },
    ];
    let inaccessibleFrames = 0;
    let omittedRoots = 0;
    for (let i = 0; include && i < roots.length; i++) {
      for (const host of roots[i]!.root.querySelectorAll('*')) {
        let root: Document | ShadowRoot | null = host.shadowRoot;
        if (host.localName === 'iframe') {
          root = (host as HTMLIFrameElement).contentDocument;
          if (!root?.documentElement) { inaccessibleFrames++; continue; }
        }
        if (!root) continue;
        if (roots.length >= 33) { omittedRoots++; continue; }
        roots.push({ root, host, parent: i });
      }
    }
    return { roots, inaccessibleFrames, omittedRoots };
  }, includeEmbedded);
}

export async function collectPageLinks(page: Page) {
  const state = await documentRoots(page);
  try {
    return await state.evaluate(({ roots }) => {
      const links = new Set<string>();
      for (const { root } of roots) {
        for (const link of root.querySelectorAll('a[href],area[href]')) {
          if (link.hasAttribute('download')) continue;
          const url = URL.parse(link.getAttribute('href')!, link.baseURI);
          if (url) links.add(url.href);
        }
      }
      return [...links];
    });
  } finally {
    await state.dispose();
  }
}

export async function captureEmbedded(page: Page) {
  const state = await documentRoots(page);
  try {
    return await state.evaluate(({ roots, inaccessibleFrames, omittedRoots }) => {
      let remaining = 2_000_000;
      const result = roots.slice(1).map(({ root, host, parent }) => {
        const doc = root.nodeType === Node.DOCUMENT_NODE ? root as Document : null;
        const kind = doc ? 'frame' : 'shadow';
        const markup = doc ? doc.documentElement.outerHTML : (root as ShadowRoot).innerHTML;
        const html = markup.slice(0, Math.min(remaining, 256_000));
        remaining -= html.length;
        const links: string[] = [];
        const controls: string[][] = [];
        let truncated = markup.length !== html.length;
        for (const el of root.querySelectorAll('a[href],area[href],button,input,select,textarea,summary,[role],[aria-label],[alt]')) {
          if (controls.length >= 256) { truncated = true; break; }
          if (el.matches('a[href],area[href]')) {
            const url = URL.parse(el.getAttribute('href')!, el.baseURI);
            links.push(url?.origin === location.origin ? url.pathname + url.search + url.hash : url?.href ?? '');
          }
          controls.push([el.localName, ...['aria-label', 'alt', 'role', 'aria-expanded', 'aria-selected', 'disabled', 'type']
            .map(attr => el.hasAttribute(attr) ? `${attr}=${el.getAttribute(attr)}` : '')]);
        }
        let text = '';
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const el = node.parentElement;
          if (el?.closest('style,script,template,noscript,head,[hidden]')) continue;
          const word = node.textContent?.trim().replace(/\s+/g, ' ');
          if (word) text += (text ? ' ' : '') + word;
          if (text.length > 16384) { truncated = true; break; }
        }
        const url = doc ? URL.parse(doc.URL) : null;
        const path = url?.protocol === 'about:' ? url.href : url?.origin === location.origin ? url.pathname + url.search + url.hash : url?.protocol ?? '';
        // Count element siblings only. This survives whitespace and comment changes
        // when the document or shadow fragment is parsed again for reconstruction.
        const hostPath: number[] = [];
        for (let el = host; el; el = el.parentElement) {
          if (hostPath.length === 250) { truncated = true; break; }
          let index = 0;
          for (let prev = el.previousElementSibling; prev; prev = prev.previousElementSibling) index++;
          hostPath.unshift(index);
        }
        const adopted: string[] = [];
        for (const sheet of root.adoptedStyleSheets ?? []) {
          if (sheet.disabled) continue;
          if (adopted.length === 128) { truncated = true; break; }
          try {
            let rules = '';
            for (const rule of sheet.cssRules) {
              rules += rule.cssText + '\n';
              if (rules.length > Math.min(remaining, 256_000)) break;
            }
            const css = sheet.media.mediaText ? `@media ${sheet.media.mediaText} {${rules}}` : rules;
            if (css.length > Math.min(remaining, 256_000)) { truncated = true; break; }
            remaining -= css.length;
            adopted.push(css);
          } catch { truncated = true; }
        }
        return { kind, host: host!.localName, hostPath, hostId: host!.id, parent, path,
          base: root.baseURI, adopted, text: text.slice(0, 16384), links, controls, html, truncated };
      });
      return { roots: result, inaccessibleFrames, omittedRoots };
    });
  } finally {
    await state.dispose();
  }
}

export type EmbeddedEvidence = Awaited<ReturnType<typeof captureEmbedded>>;

export function compareEmbedded(expected: EmbeddedEvidence, actual: EmbeddedEvidence): string[] {
  const failures: string[] = [];
  if (actual.roots.length !== expected.roots.length) failures.push(`Embedded root count changed: ${expected.roots.length} to ${actual.roots.length}`);
  if (actual.inaccessibleFrames !== expected.inaccessibleFrames || actual.omittedRoots !== expected.omittedRoots) {
    failures.push('Embedded document coverage changed');
  }
  let frames = 0;
  let shadows = 0;
  for (const [i, root] of expected.roots.entries()) {
    const label = root.kind === 'frame' ? `Frame ${++frames}` : `Shadow root ${++shadows}`;
    const observed = actual.roots[i];
    if (!observed) { failures.push(`${label}: missing`); continue; }
    // Serialized HTML includes the offline shim and incidental class names.
    for (const field of ['kind', 'parent', 'path', 'text', 'links', 'controls'] as const) {
      if (!isDeepStrictEqual(root[field], observed[field])) failures.push(`${label}: ${field} changed`);
    }
  }
  return failures;
}
