import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AssetRecord } from './types.ts';
import { sha256Hex, writeFileAtomic } from './utils.ts';

const SHA256_RE = /^[0-9a-f]{64}$/;

export interface StoredBlob {
  readonly sha256: string;
  readonly blobPath: string;
  readonly decodedBytes: number;
}

export class BlobStore {
  private readonly writes = new Map<string, Promise<void>>();
  readonly rootDir: string;
  readonly blobsDir: string;

  constructor(rootDir: string) {
    this.rootDir = rootDir;
    this.blobsDir = join(rootDir, 'blobs');
  }

  private resolveHashPath(sha256: string): string {
    if (!SHA256_RE.test(sha256)) {
      throw new Error(`Invalid SHA-256 hash: ${sha256}`);
    }
    return join(this.blobsDir, sha256);
  }

  async has(sha256: string): Promise<boolean> {
    try {
      await this.get(sha256);
      return true;
    } catch {
      return false;
    }
  }

  async put(bytes: Uint8Array): Promise<StoredBlob> {
    const hash = sha256Hex(bytes);
    const fullPath = this.resolveHashPath(hash);
    let pending = this.writes.get(hash);
    if (!pending) {
      pending = this.has(hash).then(async valid => {
        if (valid) return;
        await writeFileAtomic(fullPath, bytes);
        await this.get(hash);
      }).finally(() => this.writes.delete(hash));
      this.writes.set(hash, pending);
    }
    await pending;
    return {
      sha256: hash,
      blobPath: `blobs/${hash}`,
      decodedBytes: bytes.byteLength,
    };
  }

  async get(sha256: string): Promise<Buffer> {
    const fullPath = this.resolveHashPath(sha256);
    const bytes = await readFile(fullPath);
    if (sha256Hex(bytes) !== sha256) throw new Error(`Blob hash mismatch: ${sha256}`);
    return bytes;
  }

  async getByBlobPath(blobPath: string): Promise<Buffer> {
    const match = blobPath.match(/^blobs\/([0-9a-f]{64})$/);
    if (!match?.[1]) {
      throw new Error(`Invalid blob path: ${blobPath}`);
    }
    return this.get(match[1]);
  }
}

export async function checkStoredAssets(store: BlobStore, assets: readonly AssetRecord[]): Promise<{
  hashChecked: number; hashMatched: number; failedAssetIds: string[];
}> {
  const failedAssetIds: string[] = [];
  for (const asset of assets) {
    try {
      if (asset.blobPath !== `blobs/${asset.sha256}` || (await store.get(asset.sha256)).length !== asset.decodedBytes) {
        failedAssetIds.push(asset.id);
      }
    } catch {
      failedAssetIds.push(asset.id);
    }
  }
  return { hashChecked: assets.length, hashMatched: assets.length - failedAssetIds.length, failedAssetIds };
}
