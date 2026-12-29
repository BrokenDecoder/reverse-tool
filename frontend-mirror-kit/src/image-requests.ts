import type { CDPSession } from 'playwright';
import type { AssetRecord } from './types.ts';
import { normalizeUrl } from './utils.ts';

// Playwright can omit Accept on cancelled requests. Chromium exposes it in a
// separate event which can arrive before requestWillBeSent. Keep only Accept.
export function trackImageCancellations(session: CDPSession) {
  const accepts = new Map<string, string>();
  const images = new Map<string, string>();
  const cancelled = new Map<string, (string | undefined)[]>();
  const clear = (id: string) => {
    images.delete(id);
    accepts.delete(id);
  };
  session.on('Network.requestWillBeSentExtraInfo', ({ requestId, headers }) => {
    const accept = headers['accept'] ?? headers['Accept'];
    if (typeof accept === 'string') accepts.set(requestId, accept);
  });
  session.on('Network.requestWillBeSent', ({ requestId, request, type, redirectResponse }) => {
    if (redirectResponse) return clear(requestId);
    if (type !== 'Image' || request.method !== 'GET') return;
    const url = normalizeUrl(request.url);
    if (url) images.set(requestId, url);
  });
  session.on('Network.loadingFinished', ({ requestId }) => clear(requestId));
  session.on('Network.loadingFailed', ({ requestId, errorText }) => {
    const url = images.get(requestId);
    if (url && errorText === 'net::ERR_ABORTED') {
      const group = cancelled.get(url) ?? [];
      group.push(accepts.get(requestId));
      cancelled.set(url, group);
    }
    clear(requestId);
  });
  return cancelled;
}

export function recoveredImage(assets: readonly AssetRecord[], viewport: string, url: string,
  accepts: readonly (string | undefined)[], failedIds: ReadonlySet<string>) {
  if (!accepts.length) return;
  const candidates = assets.filter(a => a.finalUrl === url && a.observedIn?.includes(viewport) && a.method === 'GET');
  const [asset] = candidates;
  if (!asset || candidates.length !== 1 || asset.url !== url || asset.redirectChain.length ||
      asset.discoverySource !== 'runtime-navigation' || asset.status !== 200 || asset.isRsc ||
      asset.resourceType !== 'image' || !asset.contentType.startsWith('image/') || failedIds.has(asset.id)) return;
  const vary = asset.responseHeaders.vary?.trim().toLowerCase();
  if (vary && (vary !== 'accept' || !asset.varyBy?.accept || accepts.some(value => value !== asset.varyBy!.accept))) return;
  return asset.id;
}
