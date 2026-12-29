import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { PNG } from 'pngjs';
import { BlobStore } from '../src/blob-store.ts';
import { comparePngBuffers, verifyMirrorOrRebuild } from '../src/verify.ts';

function image(width: number, height: number, color = 255): Buffer {
  const png = new PNG({ width, height });
  png.data.fill(color);
  for (let i = 3; i < png.data.length; i += 4) png.data[i] = 255;
  return PNG.sync.write(png);
}

describe('image dimensions and similarity', () => {
  for (const [width, height] of [[100, 100], [100, 400], [50, 200], [200, 200], [101, 199]] as const) {
    it(`counts unmatched area for 100x200 vs ${width}x${height}`, () => {
      const result = comparePngBuffers(image(100, 200), image(width, height));
      const overlap = Math.min(100, width) * Math.min(200, height);
      const union = 20000 + width * height - overlap;
      assert.ok(Math.abs(result.mismatchRatio - (1 - overlap / union)) < 0.000001);
      assert.ok(result.ssimScore < 1);
      const diff = PNG.sync.read(result.diffPng);
      assert.equal(diff.width, Math.max(100, width));
      assert.equal(diff.height, Math.max(200, height));
    });
  }
  it('accepts identical pixels', () => {
    const r = comparePngBuffers(image(64, 64), image(64, 64));
    assert.equal(r.maxPatchMismatch, 0);
    assert.equal(r.ssimScore, 1);
    assert.equal(r.mismatchRatio, 0);
  });
  it('detects a complete color change', () => {
    const r = comparePngBuffers(image(64, 64), image(64, 64, 0));
    assert.equal(r.maxPatchMismatch, 1);
    assert.equal(r.mismatchRatio, 1);
    assert.ok(r.ssimScore < 0.05);
  });
  it('rejects invalid PNG input', () => {
    assert.throws(() => comparePngBuffers(image(64, 64), Buffer.from('oops')));
  });
});

describe('verification requires evidence', () => {
  for (const [key, val] of [['routes', []], ['viewports', []], ['reloads', 0], ['reloads', -1],
    ['reloads', 1.5], ['minSsim', 1.1], ['maxMismatchRatio', -1], ['maxPatchMismatch', 1.01], ['maxBoxShiftPx', NaN]] as const) {
    it(`rejects ${key}=${JSON.stringify(val)}`, async t => {
      const rootDir = await mkdtemp(join(tmpdir(), 'mirror-empty-'));
      t.after(() => rm(rootDir, { recursive: true, force: true }));
      const manifest = { routes: [{}], viewports: [{}], [key]: val };
      await writeFile(join(rootDir, 'manifest.json'), JSON.stringify(manifest));
      await assert.rejects(verifyMirrorOrRebuild({ rootDir, candidateOrigin: 'http://localhost', [key]: val }), new RegExp(key, 'i'));
    });
  }
});

describe('blob integrity', () => {
  for (const operation of ['has', 'put', 'get'] as const) {
    it(`${operation} checks bytes when a blob was corrupted`, async t => {
      const dir = await mkdtemp(join(tmpdir(), 'mirror-corrupt-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const store = new BlobStore(dir);
      const original = Buffer.from('original');
      const blob = await store.put(original);
      await writeFile(join(dir, blob.blobPath), 'modified');
      if (operation === 'has') assert.equal(await store.has(blob.sha256), false);
      if (operation === 'get') await assert.rejects(store.getByBlobPath(blob.blobPath), /hash|integrity/i);
      if (operation === 'put') {
        await store.put(original);
        assert.deepEqual(await store.get(blob.sha256), original);
      }
    });
  }
  it('keeps concurrent duplicate writes readable', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'mirror-parallel-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const store = new BlobStore(dir);
    const bytes = Buffer.alloc(256 * 1024, 34);
    const blobs = await Promise.all(Array.from({ length: 8 }, () => store.put(bytes)));
    assert.equal(new Set(blobs.map(b => b.blobPath)).size, 1);
    assert.deepEqual(await store.get(blobs[0]!.sha256), bytes);
  });
});
