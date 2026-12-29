import pixelmatch from 'pixelmatch';
import { PNG } from 'pngjs';
import { ssim } from 'ssim.js';
import type { ImageMetrics, LayoutBoxRecord } from './types.ts';

// Pixelmatch differences are red; AA pixels are yellow and unchanged pixels gray.
// Sum adjacent 32px cells to test overlapping 64px squares, including at edges.
function patchMismatch(diff: PNG): number {
  const stride = 32;
  const cols = Math.ceil(diff.width / stride);
  const counts = new Uint16Array(cols * Math.ceil(diff.height / stride));
  for (let y = 0; y < diff.height; y++) {
    const row = Math.floor(y / stride) * cols;
    for (let x = 0, p = 4 * y * diff.width; x < diff.width; x++, p += 4) {
      if (diff.data[p] === 255 && diff.data[p + 1] === 0 && diff.data[p + 2] === 0) {
        counts[row + Math.floor(x / stride)]!++;
      }
    }
  }
  let peak = 0;
  for (let i = 0; i < counts.length; i++) {
    const right = (i + 1) % cols !== 0;
    peak = Math.max(peak, counts[i]! + (counts[i + cols] ?? 0) +
      (right ? counts[i + 1]! + (counts[i + cols + 1] ?? 0) : 0));
  }
  return peak / (4 * stride ** 2);
}

export function comparePngBuffers(baseline: Buffer, candidate: Buffer): ImageMetrics & { diffPng: Buffer } {
  const a = PNG.sync.read(baseline);
  const b = PNG.sync.read(candidate);
  const width = Math.min(a.width, b.width);
  const height = Math.min(a.height, b.height);
  const overlap = width * height;
  const union = a.width * a.height + b.width * b.height - overlap;
  const dimensionsMatch = union === overlap;
  const common = (src: PNG): PNG => {
    if (src.width === width && src.height === height) return src;
    const out = new PNG({ width, height });
    PNG.bitblt(src, out, 0, 0, width, height, 0, 0);
    return out;
  };
  const left = common(a);
  const right = common(b);
  const diff = new PNG({ width, height });
  const changed = pixelmatch(left.data, right.data, diff.data, width, height, { threshold: 0.15 });
  const identical = left.data.equals(right.data);
  const asImage = (png: PNG) => ({ data: new Uint8ClampedArray(png.data), width, height });
  const similarity = identical ? 1 : ssim(asImage(left), asImage(right)).mssim;

  // Mark pixels that exist on only one side. Areas outside both images stay transparent.
  let output = diff;
  if (!dimensionsMatch) {
    output = new PNG({ width: Math.max(a.width, b.width), height: Math.max(a.height, b.height), fill: true });
    PNG.bitblt(diff, output, 0, 0, width, height, 0, 0);
    for (const src of [a, b]) {
      for (let y = 0; y < src.height; y++) {
        const start = y < height ? width : 0;
        output.data.fill(Buffer.from([255, 0, 128, 255]), (y * output.width + start) * 4, (y * output.width + src.width) * 4);
      }
    }
  }
  return {
    maxPatchMismatch: changed ? patchMismatch(diff) : 0,
    mismatchRatio: (changed + union - overlap) / union,
    ssimScore: Number.isFinite(similarity) ? similarity * overlap / union : 0,
    dimensionsMatch,
    baselineSize: `${a.width}x${a.height}`,
    candidateSize: `${b.width}x${b.height}`,
    diffPng: PNG.sync.write(output),
  };
}

function identity(box: LayoutBoxRecord): string {
  // Ignore global DOM indices from old manifests. Repeated anonymous landmarks
  // are paired in document order within their tag and role.
  const key = box.selector.startsWith(`${box.tag}#`) ? box.selector : box.tag;
  return JSON.stringify([key, box.role]);
}

export function compareLayoutBoxes(baseline: readonly LayoutBoxRecord[], candidate: readonly LayoutBoxRecord[], thresholdPx: number): {
  maxShiftPx: number; shifted: string[];
} {
  const groups = new Map<string, LayoutBoxRecord[]>();
  for (const box of candidate) {
    const key = identity(box);
    const group = groups.get(key) ?? [];
    group.push(box);
    groups.set(key, group);
  }
  const shifted: string[] = [];
  let maxShiftPx = 0;
  for (const b of baseline) {
    const c = groups.get(identity(b))?.shift();
    if (!c) {
      shifted.push(`Missing ${b.selector}`);
      continue;
    }
    const shift = Math.max(Math.abs(b.x - c.x), Math.abs(b.y - c.y), Math.abs(b.width - c.width), Math.abs(b.height - c.height));
    maxShiftPx = Math.max(maxShiftPx, shift);
    if (shift > thresholdPx) {
      const changes = (['x', 'y', 'width', 'height'] as const)
        .filter(field => b[field] !== c[field]).map(field => `${field} ${b[field]} → ${c[field]}px`);
      shifted.push(`${b.selector} (shift ${shift}px) ${b.textPreview}: ${changes.join(', ')}`);
    }
  }
  for (const group of groups.values()) {
    for (const box of group) shifted.push(`Unexpected ${box.selector}`);
  }
  return { maxShiftPx, shifted };
}
