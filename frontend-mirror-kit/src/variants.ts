import type { IncomingHttpHeaders } from 'node:http';

// Persist only public representation selectors. Never copy arbitrary request headers.
const allowed = ['accept', 'accept-language', 'sec-ch-ua-mobile', 'sec-ch-prefers-color-scheme'];
type Selectors = Readonly<Record<string, string>>;

export function variantHeaders(vary: string | undefined, headers: Record<string, string>): Record<string, string> | undefined {
  const names = new Set(vary?.toLowerCase().split(',').map(field => field.trim()));
  const selected = allowed.filter(field => names.has(field));
  if (!selected.length) return;
  return Object.fromEntries(selected.map(field => [field, headers[field] ?? '']));
}

interface Variant {
  readonly status?: number;
  readonly observedIn?: readonly string[];
  readonly varyBy?: Selectors;
  readonly sha256: string;
  readonly resourceType?: string;
  readonly contentType?: string;
}

function sameResponse(items: readonly Variant[]): boolean {
  const first = items[0];
  return items.every(item => item.sha256 === first?.sha256 && item.status === first?.status);
}

// Different browsers advertise different image codecs, even for HTML navigations.
// Only consider a fallback for a captured document or image, never an API fixture.
function acceptsAsset(item: Variant, accept = '*/*'): boolean {
  const mime = item.contentType?.split(';', 1)[0]?.trim().toLowerCase();
  if (!mime || !((item.resourceType === 'document' && mime === 'text/html') ||
      (item.resourceType === 'image' && mime.startsWith('image/')))) return false;

  // A more specific exclusion (e.g. image/avif;q=0) overrides a wildcard.
  const ranges = accept.toLowerCase().split(',').map(range => range.split(';').map(s => s.trim()));
  for (const type of [mime, mime.split('/')[0] + '/*', '*/*']) {
    const match = ranges.find(parts => parts[0] === type);
    if (!match) continue;
    const quality = match.slice(1).find(param => /^q\s*=/.test(param));
    return !quality || Number(quality.split('=')[1]) > 0;
  }
  return false;
}

export class VariantIndex<T extends Variant> {
  private readonly entries = new Map<string, T[]>();

  add(key: string, item: T): void {
    const group = this.entries.get(key) ?? [];
    group.push(item);
    this.entries.set(key, group);
  }

  has(key: string): boolean { return this.entries.has(key); }

  match(key: string, headers: IncomingHttpHeaders, profile?: string): T | undefined {
    const group = this.entries.get(key);
    if (!group) return;
    const candidates = group.filter(item => Object.entries(item.varyBy ?? {}).every(([name, value]) =>
      name === 'accept' || (allowed.includes(name) && (headers[name] ?? '') === value)));
    const exact = candidates.filter(item => item.varyBy?.accept === undefined || item.varyBy.accept === (headers.accept ?? ''));
    const matches = exact.length ? exact : candidates.filter(item => acceptsAsset(item, headers.accept));
    if (sameResponse(matches)) return matches[0];
    // A profile may disambiguate matching bodies, never override Vary or pick
    // between two responses observed in the same browser context.
    if (!profile || matches.some(item => !item.observedIn?.length)) return;
    const scoped = matches.filter(item => item.observedIn!.includes(profile));
    if (sameResponse(scoped)) return scoped[0];
  }
}
