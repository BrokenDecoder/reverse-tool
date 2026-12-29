import { join } from 'node:path';
import { transform, transformStyleAttribute, type Function as CssFunction, type Image, type UnknownAtRule, type Url } from 'lightningcss';
import type { BlobStore } from './blob-store.ts';
import { expandImports, withMedia } from './reconstruct-css.ts';
import type { AssetRecord, Manifest } from './types.ts';
import { normalizeUrl, scanSecrets, writeFileAtomic } from './utils.ts';

const extensions = new Map(Object.entries({
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/avif': 'avif',
  'image/webp': 'webp', 'image/svg+xml': 'svg', 'font/woff2': 'woff2', 'font/woff': 'woff',
  'image/apng': 'png', 'image/jpg': 'jpg', 'image/bmp': 'bmp', 'image/x-icon': 'ico',
  'application/font-woff': 'woff', 'application/font-woff2': 'woff2',
  'application/x-font-woff': 'woff', 'application/x-font-woff2': 'woff2',
  'font/ttf': 'ttf', 'font/otf': 'otf', 'application/x-font-ttf': 'ttf',
  'application/x-font-opentype': 'otf', 'application/vnd.ms-opentype': 'otf',
}));

// Charge repeated imports too: a small graph can expand exponentially.
const budget = () => ({ count: 128, bytes: 8 * 1024 * 1024, active: new Set<string>() });
type Budget = ReturnType<typeof budget>;

// A resource URL can have different bodies on mobile and desktop. Never choose
// arbitrarily between two hashes observed within the same profile.
export class Resources {
  private readonly index = new Map<string, AssetRecord | null>();
  private readonly temporary = new Map<string, AssetRecord>();
  readonly files = new Map<string, string>();
  readonly warnings = new Set<string>();

  constructor(assets: readonly AssetRecord[], profile: string, private readonly store: BlobStore) {
    for (const asset of assets) {
      if (asset.method !== 'GET' || asset.status !== 200 || asset.isRsc ||
          (asset.observedIn?.length && !asset.observedIn.includes(profile))) continue;
      for (const url of [asset.url, asset.finalUrl]) {
        const previous = this.index.get(url);
        if (previous?.observedIn?.length && !asset.observedIn?.length) continue;
        if (previous && !previous.observedIn?.length && asset.observedIn?.length) this.index.set(url, asset);
        else this.index.set(url, previous === undefined || previous?.sha256 === asset.sha256 ? asset : null);
      }
    }
  }

  bindImage(url: string, hash: string) {
    if (!url.startsWith('blob:')) return;
    for (const asset of this.index.values()) {
      if (asset?.sha256 === hash && asset.resourceType === 'image' && asset.observedIn?.length) {
        this.temporary.set(url, asset);
        return;
      }
    }
  }

  local(value: string, base: string): string | undefined {
    if (/^data:/i.test(value)) {
      const data = /^data:([\w.+/-]+);base64,([a-z0-9+/\t\n\r ]+={0,2})$/i.exec(value);
      const ext = data && extensions.get(data[1]!.toLowerCase());
      if (ext && ext !== 'svg' && /[a-z0-9+/]/i.test(data[2]!)) return value.replace(/[\t\n\r ]/g, '');
    }
    if (/^#[\w:.-]+$/.test(value)) return value;
    const url = normalizeUrl(value, base);
    const asset = this.temporary.get(value) ?? (url && this.index.get(url));
    const ext = asset && extensions.get(asset.contentType.split(';')[0]!.trim().toLowerCase());
    if (!asset || !ext || !/^[a-f0-9]{64}$/.test(asset.sha256)) {
      this.warnings.add('Missing, ambiguous or unsupported image/font references were omitted.');
      return;
    }
    const file = `assets/${asset.sha256}.${ext}`;
    this.files.set(file, asset.sha256);
    return `/${file}${new URL(value, base).hash}`;
  }

  async copy(outDir: string, copied: Set<string>) {
    for (const [file, hash] of this.files) {
      if (copied.has(file)) continue;
      await writeFileAtomic(join(outDir, 'public', file), await this.store.get(hash));
      copied.add(file);
    }
  }

  async stylesheet(url: string, media?: string): Promise<string> {
    return this.loadSheet(normalizeUrl(url), budget(), 0, media);
  }

  async styleBlock(code: Buffer, base: string, media?: string): Promise<string> {
    return this.expand(code, base, budget(), 0, media);
  }

  private omit(reason: string): string {
    this.warnings.add(reason);
    return '';
  }

  private async loadSheet(url: string | null, limits: Budget, depth: number, media?: string): Promise<string> {
    if (depth > 16) return this.omit('CSS @import depth limit reached.');
    if (depth && limits.count <= 0) return this.omit('CSS @import count limit reached.');
    if (depth) limits.count--;
    const asset = url ? this.index.get(url) : undefined;
    if (asset === null) return this.omit('Ambiguous stylesheet capture omitted.');
    if (!asset) return this.omit('Missing stylesheet capture omitted.');
    if (asset.resourceType !== 'stylesheet') return this.omit('Unsupported stylesheet resource omitted.');
    if (limits.active.has(asset.finalUrl)) return this.omit('CSS @import cycle omitted.');
    if (asset.decodedBytes > limits.bytes) return this.omit('Stylesheet byte limit reached.');
    let code: Buffer;
    try { code = await this.store.get(asset.sha256); }
    catch { return this.omit('Could not read a stylesheet capture.'); }
    limits.active.add(asset.finalUrl);
    try { return await this.expand(code, asset.finalUrl, limits, depth, media); }
    finally { limits.active.delete(asset.finalUrl); }
  }

  private async expand(code: Buffer, base: string, limits: Budget, depth: number, media?: string): Promise<string> {
    if (code.length > limits.bytes) return this.omit('Stylesheet byte limit reached.');
    limits.bytes -= code.length;
    try {
      const sheet = this.parse(code, base, limits.count);
      const result = sheet.hasImports ? await expandImports(sheet.css, value =>
        this.loadSheet(normalizeUrl(value, base), limits, depth + 1)) : sheet.css;
      return withMedia(result, media);
    } catch {
      return this.omit('A stylesheet or media query could not be parsed.');
    }
  }

  private visitor(base: string) {
    const rewrite = (node: Url) => ({ ...node, url: this.local(node.url, base) ?? 'data:,' });
    return {
      Url: rewrite,
      // Lightning CSS doesn't invoke its Url visitor on image-set options.
      Image: (node: Image) => {
        if (node.type !== 'image-set') return;
        for (const { image } of node.value.options) if (image.type === 'url') image.value = rewrite(image.value);
        return node;
      },
      // Custom properties contain unparsed functions. Only direct strings
      // are image candidates; nested type("image/png") is a descriptor.
      Function: (fn: CssFunction) => {
        if (!/^(?:-webkit-)?image-set$/i.test(fn.name)) return;
        for (const arg of fn.arguments) {
          if (arg.type === 'token' && arg.value.type === 'string') {
            arg.value.value = this.local(arg.value.value, base) ?? 'data:,';
          }
        }
        return { type: 'function' as const, value: fn };
      },
    };
  }

  private parse(code: Buffer, base: string, remaining?: number) {
    let hasImports = false;
    const result = transform({ code, filename: 'page.css', errorRecovery: true, visitor: {
      ...this.visitor(base), Rule: {
        import: () => {
          if (remaining !== undefined && remaining-- > 0) { hasImports = true; return; }
          this.warnings.add(remaining === undefined ? 'CSS @import rules were omitted.' : 'CSS @import count limit reached.');
          return [];
        },
        unknown: ({ name }: UnknownAtRule) => {
          if (name.toLowerCase() === 'import') {
            this.warnings.add('Invalid nested CSS @import omitted.');
            return [];
          }
        },
      },
    } });
    if (result.warnings.some(w => w.type !== 'AtRuleInvalid')) this.warnings.add('Invalid CSS was skipped during parsing.');
    return { css: result.code.toString(), hasImports };
  }

  css(code: Buffer, base: string, inline = false, media?: string) {
    try {
      if (inline) return transformStyleAttribute({ code, visitor: this.visitor(base) }).code.toString();
      return withMedia(this.parse(code, base).css, media);
    } catch {
      this.warnings.add('A stylesheet or inline style could not be parsed.');
      return '';
    }
  }
}

// Opt-in mock bindings export only unique strings actually rendered in the DOM.
// Leave the rest of the payload, including request metadata, in the capture.
export async function mockStrings(manifest: Manifest, store: BlobStore, profile: string) {
  const keys = new Map<string, string | null>();
  let remaining = 50_000;
  function walk(value: unknown, key: string, depth: number) {
    if (depth > 8 || --remaining < 0) return;
    if (typeof value === 'string' && value.length >= 4 && value.length <= 512 && !scanSecrets(value, 'mock').length) {
      keys.set(value, keys.has(value) ? null : key);
    } else if (value && typeof value === 'object') {
      for (const [field, child] of Object.entries(value)) {
        if (remaining <= 0) break;
        if (/^[a-z0-9_-]{1,48}$/i.test(field)) walk(child, `${key}.${field}`, depth + 1);
      }
    }
  }
  for (const [i, mock] of manifest.apiMocks.entries()) {
    if (mock.method !== 'GET' || mock.status !== 200 || mock.matchKey.isRsc || !/^application\/json\b/i.test(mock.contentType) ||
        !mock.observedIn?.includes(profile) || new URL(mock.url).origin !== manifest.targetOrigin) continue;
    const bytes = await store.get(mock.sha256);
    if (bytes.length > 1_000_000) continue;
    try { walk(JSON.parse(bytes.toString()), `response${i + 1}`, 0); }
    catch { /* Malformed JSON cannot provide bindings. */ }
  }
  return keys;
}
