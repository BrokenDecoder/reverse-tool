import { randomUUID } from 'node:crypto';
import type { Page } from 'playwright';
import type { BlobStore } from './blob-store.ts';
import { documentRoots } from './embedded.ts';
import type { AssetRecord } from './types.ts';

const policy = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'";

// Build a detached document per root. Children are finished before their hosts,
// so shadow templates and srcdoc frames need no application code to display.
export async function renderStaticHtml(page: Page, assets: readonly AssetRecord[], store: BlobStore, viewport: string) {
  const token = randomUUID();
  const documents = await documentRoots(page);
  const result = await documents.evaluate(({ roots, inaccessibleFrames, omittedRoots }, { policy, token }) => {
    const warnings = new Set<string>();
    if (inaccessibleFrames || omittedRoots) warnings.add('Some embedded content was unavailable or exceeded the root limit.');
    const images: string[] = [];
    const fragments = new Map<Element, HTMLTemplateElement | string>();
    const inert = document.implementation.createHTMLDocument('');
    const banned = 'script,base,meta,link,style,object,embed,portal,template,noscript,source,track,frame,frameset,animate,animateMotion,animateTransform,set,foreignObject,xmp,noembed,noframes,plaintext';
    const remove = new Set(['src', 'srcset', 'srcdoc', 'action', 'formaction', 'ping', 'autofocus', 'poster', 'background',
      'target', 'integrity', 'nonce', 'value', 'contenteditable', 'is', 'download', 'manifest', 'allow', 'formtarget']);
    for (const { root, host } of roots.reverse()) {
      const doc = root.nodeType === Node.DOCUMENT_NODE ? root as Document : null;
      const tpl = inert.createElement('template');
      tpl.setAttribute('shadowrootmode', 'open');
      const stack: [Node, Node][] = [[root, tpl.content]];
      while (stack.length) {
        const [source, dest] = stack.pop()!;
        for (const child of source.childNodes) {
          if (child.nodeType === Node.TEXT_NODE) {
            dest.appendChild(inert.createTextNode(child.textContent ?? ''));
            continue;
          }
          if (child.nodeType !== Node.ELEMENT_NODE) continue;
          const el = child as Element;
          if (el.matches(banned)) continue;
          const copy = inert.importNode(el, false);
          for (const attr of [...copy.attributes]) {
            const name = attr.localName.toLowerCase();
            if (remove.has(name) || name.startsWith('on') || name.startsWith('data-') || name === 'href') copy.removeAttributeNode(attr);
          }
          if (el.localName === 'a' && el.hasAttribute('href')) copy.setAttribute('href', '#');
          if (el.localName === 'img') {
            const url = (el as HTMLImageElement).currentSrc || (el as HTMLImageElement).src;
            if (/^data:image\/(?:png|jpeg|gif|webp|avif);base64,/i.test(url)) copy.setAttribute('src', url);
            else if (url) copy.setAttribute('src', `${token}-${images.push(url) - 1}-end`);
          }
          if (el.matches('canvas,video,audio')) warnings.add('Canvas and media playback are not exported.');
          const nested = fragments.get(el);
          if (el.localName === 'iframe') {
            copy.setAttribute('sandbox', '');
            if (typeof nested === 'string') copy.setAttribute('srcdoc', nested);
          } else if (nested && typeof nested !== 'string') copy.appendChild(nested);
          dest.appendChild(copy);
          if (!el.matches('iframe,textarea')) stack.push([el, copy]);
        }
      }
      const head = doc ? tpl.content.querySelector('head') : tpl.content;
      if (!head) { warnings.add('A non-HTML document was omitted.'); continue; }
      if (doc) {
        const meta = inert.createElement('meta');
        meta.httpEquiv = 'Content-Security-Policy';
        meta.content = policy;
        const size = inert.createElement('meta');
        size.name = 'viewport';
        size.content = doc.querySelector<HTMLMetaElement>('meta[name="viewport"]')?.content ?? 'width=device-width, initial-scale=1';
        const charset = inert.createElement('meta');
        charset.setAttribute('charset', 'utf-8');
        head.prepend(charset, meta, size);
      }
      for (const sheet of [...root.styleSheets, ...root.adoptedStyleSheets]) {
        if (sheet.disabled) continue;
        const style = inert.createElement('style');
        if (sheet.media.mediaText) style.media = sheet.media.mediaText;
        try {
          const rules: string[] = [];
          for (const rule of sheet.cssRules) {
            if (rule.type === CSSRule.IMPORT_RULE) { warnings.add('CSS imports were skipped.'); continue; }
            if (/url\((?!\s*["']?(?:data:|#))/i.test(rule.cssText)) warnings.add('External CSS resources are blocked.');
            rules.push(rule.cssText.replace(/<\/style/gi, '<\\/style'));
          }
          style.textContent = `\n${rules.join('\n')}\n`;
          head.appendChild(style);
        } catch { warnings.add('A stylesheet was unreadable.'); }
      }
      if (!host) return { html: `<!doctype html>\n${tpl.innerHTML}`, images, warnings: [...warnings] };
      if (!doc) fragments.set(host, tpl);
      else if (tpl.innerHTML.length <= 2_000_000) fragments.set(host, `<!doctype html>${tpl.innerHTML}`);
      else warnings.add('A frame exceeded the static document size limit.');
    }
    throw new Error('No HTML document to export');
  }, { policy, token }).finally(() => documents.dispose());

  // Only substitute recorded bytes on the Node side. Never request a missing image.
  const warnings = new Set(result.warnings);
  const byUrl = new Map<string, AssetRecord | null>();
  for (const asset of assets) {
    if (asset.resourceType !== 'image' || !asset.observedIn?.includes(viewport)) continue;
    for (const url of [asset.url, asset.finalUrl]) {
      const previous = byUrl.get(url);
      byUrl.set(url, previous === undefined || previous?.sha256 === asset.sha256 ? asset : null);
    }
  }
  let remaining = 8 * 1024 * 1024;
  const sources: string[] = [];
  for (const url of result.images) {
    const asset = byUrl.get(url.split('#')[0]!);
    const mime = asset?.contentType.split(';')[0]?.toLowerCase();
    if (asset && mime && /^image\/(png|jpeg|gif|webp|avif)$/.test(mime) && asset.decodedBytes <= remaining) {
      remaining -= asset.decodedBytes;
      sources.push(`data:${mime};base64,${(await store.get(asset.sha256)).toString('base64')}`);
    } else {
      sources.push('data:,');
      warnings.add('Some images were unavailable, ambiguous, unsupported or over the 8 MiB budget.');
    }
  }
  const html = result.html.replace(new RegExp(`${token}-(\\d+)-end`, 'g'), (_, i: string) => sources[Number(i)] ?? 'data:,');
  return { html, warnings: [...warnings] };
}
