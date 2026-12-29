import type { Page, Request } from 'playwright';
import type { AccessBlock } from './types.ts';
import { assertUrlAllowed, isLikelyLoginRedirect } from './utils.ts';

export async function accessBarrier(page: Page, requested: string, status?: number): Promise<AccessBlock['reason'] | undefined> {
  if (status === 401 || status === 403) return `HTTP ${status}`;
  if (isLikelyLoginRedirect(page.url()) && !isLikelyLoginRedirect(requested)) return 'login-redirect';
  // Look for an explicit requirement, not a sign-in link or a hidden modal.
  const required = await page.evaluate(() => {
    const prompt = /\b(?:to continue(?: browsing)?,? (?:please )?(?:log|sign) in|(?:log|sign) in to (?:continue|access this page|view this (?:content|page))|(?:login|sign-in|authentication) required|you must (?:log|sign) in)\b/i;
    const text = document.body?.innerText.replace(/\s+/g, ' ') ?? '';
    if (!prompt.test(text)) return false;
    for (const el of document.querySelectorAll<HTMLElement>('input[type=password],h1,h2,[role=heading],[role=dialog]')) {
      if (!el.checkVisibility({ opacityProperty:true, visibilityProperty:true }) || !el.getClientRects().length) continue;
      if (el instanceof HTMLInputElement || prompt.test(el.innerText.replace(/\s+/g, ' '))) return true;
    }
    return false;
  });
  return required ? 'login-required' : undefined;
}

export function assetScope(targetOrigin: string, origins: readonly string[] = [], includeExternal = false, allowLocal = false) {
  if (origins.length && includeExternal) throw new Error('Choose --asset-origins or --include-external');
  const permitted = new Set([targetOrigin]);
  for (const raw of origins) {
    if (!/^https?:\/\/[^\s\\/?#@*]+\/?$/i.test(raw)) throw new Error('Expected an exact HTTP(S) asset origin');
    const url = assertUrlAllowed(raw, allowLocal);
    if (!allowLocal && url.protocol !== 'https:') throw new Error('External asset origins require HTTPS');
    permitted.add(url.origin);
  }
  const allows = (url: URL) => !url.username && !url.password && (includeExternal || permitted.has(url.origin));
  const records = (req: Request) => {
    for (let hop: Request | null = req; hop; hop = hop.redirectedFrom()) {
      const url = new URL(hop.url());
      if (!allows(url)) return false;
      if (!includeExternal && url.origin !== targetOrigin && (hop.method() !== 'GET' ||
          !['image','script','stylesheet','font','media'].includes(hop.resourceType()))) return false;
    }
    return true;
  };
  return { allows, records };
}
