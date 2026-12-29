import { parse as parseHtml, serialize as serializeHtml, type DefaultTreeAdapterTypes } from 'parse5';
import type { ComputedStyleSample } from './types.ts';
import { sha256Hex } from './utils.ts';

interface RgbaColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

export interface ColorToken {
  readonly hex: string;
  readonly rgba: string;
  readonly count: number;
  readonly roles: readonly string[];
}

export interface DesignTokens {
  readonly colors: readonly ColorToken[];
  readonly fontFamilies: readonly { value: string; count: number }[];
  readonly fontSizes: readonly { value: string; count: number }[];
  readonly fontWeights: readonly { value: string; count: number }[];
  readonly borderRadii: readonly { value: string; count: number }[];
  readonly boxShadows: readonly { value: string; count: number }[];
  readonly maxWidths: readonly { value: string; count: number }[];
}

function parseColor(raw: string): RgbaColor | null {
  const s = raw.trim().toLowerCase();
  if (!s || s === 'transparent' || s === 'rgba(0, 0, 0, 0)') return null;
  const rgbaMatch = s.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/);
  if (rgbaMatch) {
    const a = rgbaMatch[4] !== undefined ? Number(rgbaMatch[4]) : 1;
    if (a === 0) return null;
    return {
      r: Math.round(Number(rgbaMatch[1])),
      g: Math.round(Number(rgbaMatch[2])),
      b: Math.round(Number(rgbaMatch[3])),
      a: Number(a.toFixed(3)),
    };
  }
  const hexMatch = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/);
  if (hexMatch?.[1]) {
    const h = hexMatch[1];
    const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
    return {
      r: Number.parseInt(full.slice(0, 2), 16),
      g: Number.parseInt(full.slice(2, 4), 16),
      b: Number.parseInt(full.slice(4, 6), 16),
      a: 1,
    };
  }
  return null;
}

function colorDistance(a: RgbaColor, b: RgbaColor): number {
  const dr = a.r - b.r;
  const dg = a.g - b.g;
  const db = a.b - b.b;
  const da = (a.a - b.a) * 255;
  return Math.sqrt(dr * dr + dg * dg + db * db + da * da);
}

function toHex(c: RgbaColor): string {
  const part = (n: number): string => Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0');
  return `#${part(c.r)}${part(c.g)}${part(c.b)}`;
}

function tally(values: readonly string[], skipValues: readonly string[] = []): { value: string; count: number }[] {
  const map = new Map<string, number>();
  const skip = new Set(skipValues);
  for (const raw of values) {
    const v = raw.trim();
    if (!v || skip.has(v)) continue;
    map.set(v, (map.get(v) ?? 0) + 1);
  }
  return Array.from(map.entries())
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 24);
}

export function clusterDesignTokens(samples: readonly ComputedStyleSample[]): DesignTokens {
  interface Cluster {
    rgba: RgbaColor;
    count: number;
    roles: Set<string>;
  }
  const clusters: Cluster[] = [];

  const pushColor = (raw: string, role: string): void => {
    const parsed = parseColor(raw);
    if (!parsed) return;
    const hit = clusters.find((c) => colorDistance(c.rgba, parsed) <= 10);
    if (hit) {
      hit.count += 1;
      hit.roles.add(role);
    } else {
      clusters.push({ rgba: parsed, count: 1, roles: new Set([role]) });
    }
  };

  for (const s of samples) {
    pushColor(s.color, 'text');
    pushColor(s.backgroundColor, 'background');
    pushColor(s.borderColor, 'border');
  }

  const colors: ColorToken[] = clusters
    .sort((a, b) => b.count - a.count)
    .slice(0, 32)
    .map((c) => ({
      hex: toHex(c.rgba),
      rgba: `rgba(${c.rgba.r}, ${c.rgba.g}, ${c.rgba.b}, ${c.rgba.a})`,
      count: c.count,
      roles: Array.from(c.roles).sort(),
    }));

  return {
    colors,
    fontFamilies: tally(samples.map((s) => s.fontFamily)),
    fontSizes: tally(samples.map((s) => s.fontSize)),
    fontWeights: tally(samples.map((s) => s.fontWeight)),
    borderRadii: tally(samples.map((s) => s.borderRadius), ['0px']),
    boxShadows: tally(samples.map((s) => s.boxShadow), ['none']),
    maxWidths: tally(samples.map((s) => s.maxWidth), ['none']),
  };
}

interface P5Node {
  nodeName: string;
  tagName?: string;
  attrs?: { name: string; value: string }[];
  childNodes?: P5Node[];
  value?: string;
  parentNode?: P5Node;
  namespaceURI?: string;
}

const STRIP_TAGS = new Set(['script', 'style', 'noscript', 'link', 'meta', 'iframe']);

function isTrackingPixel(node: P5Node): boolean {
  if (node.tagName !== 'img') return false;
  const w = node.attrs?.find((a) => a.name === 'width')?.value;
  const h = node.attrs?.find((a) => a.name === 'height')?.value;
  return w === '1' && h === '1';
}

export interface PrunedDomResult {
  readonly semanticHtml: string;
  readonly svgs: readonly { readonly ref: string; readonly sha256: string; readonly markup: string }[];
}

export function deduplicateSvgsAndPruneDom(
  postJsHtml: string,
  existingSvgRegistry?: Map<string, { ref: string; sha256: string; markup: string }>,
): PrunedDomResult {
  const doc = parseHtml(postJsHtml) as unknown as P5Node;
  const registry = existingSvgRegistry ?? new Map<string, { ref: string; sha256: string; markup: string }>();

  const transformChildren = (parent: P5Node): void => {
    if (!parent.childNodes) return;
    const nextChildren: P5Node[] = [];

    for (const child of parent.childNodes) {
      if (child.nodeName === '#comment') continue;
      const tag = (child.tagName ?? child.nodeName).toLowerCase();
      if (STRIP_TAGS.has(tag) || isTrackingPixel(child)) continue;

      if (tag === 'img' && child.attrs) {
        child.attrs = child.attrs.map((a) =>
          (a.name === 'src' || a.name === 'srcset') && a.value.startsWith('data:') && a.value.length > 256
            ? { name: a.name, value: '[inline-data-uri-omitted]' }
            : a,
        );
      }

      if (tag === 'svg') {
        const tempDoc = { nodeName: '#document-fragment', childNodes: [child] } as unknown as DefaultTreeAdapterTypes.DocumentFragment;
        const svgMarkup = serializeHtml(tempDoc).trim();
        const hash = sha256Hex(svgMarkup);
        let entry = registry.get(hash);
        if (!entry) {
          const ref = `svg-${String(registry.size + 1).padStart(3, '0')}`;
          entry = { ref, sha256: hash, markup: svgMarkup };
          registry.set(hash, entry);
        }
        nextChildren.push({
          nodeName: 'svg',
          tagName: 'svg',
          namespaceURI: 'http://www.w3.org/2000/svg',
          attrs: [{ name: 'data-svg-ref', value: entry.ref }],
          childNodes: [],
          parentNode: parent,
        });
        continue;
      }

      if (child.attrs) {
        child.attrs = child.attrs.filter((a) => !a.name.startsWith('data-reactid') && a.name !== 'nonce');
      }

      transformChildren(child);
      nextChildren.push(child);
    }
    parent.childNodes = nextChildren;
  };

  transformChildren(doc);
  const semanticHtml = serializeHtml(doc as unknown as DefaultTreeAdapterTypes.Document);
  return {
    semanticHtml,
    svgs: Array.from(registry.values()),
  };
}
