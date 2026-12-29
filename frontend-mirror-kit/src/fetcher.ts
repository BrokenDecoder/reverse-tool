import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BlobStore } from './blob-store.ts';
import { variantHeaders } from './variants.ts';
import { inferMimeType, resourceKindFromMimeOrUrl, validateCapturedAsset } from './integrity.ts';
import type { AssetRecord, AssetStatus, CrawlEntryState, CrawlState } from './types.ts';
import {
  assertUrlAllowed,
  isLikelyLoginRedirect,
  normalizeUrl,
  sha256Hex,
  sleep,
  toHeadersRecord,
  writeJsonAtomic,
} from './utils.ts';

export interface FetcherOptions {
  readonly allowsUrl?: (url: URL) => boolean;
  readonly rootDir: string;
  readonly store: BlobStore;
  readonly allowLocal?: boolean;
  readonly maxConcurrency?: number;
  readonly maxRequestsPerSecond?: number;
  readonly maxRetries?: number;
  readonly maxRetryAfterMs?: number;
  readonly timeoutMs?: number;
  readonly maxRedirects?: number;
  readonly userAgent?: string;
}

export interface FetchBatchResult {
  readonly records: readonly AssetRecord[];
  readonly cachedRecords: readonly AssetRecord[];
  readonly skippedCached: number;
  readonly rejectedSpaFallbacks: number;
  readonly lockedSkipped: number;
  readonly errors: number;
  readonly entries: Readonly<Record<string, CrawlEntryState>>;
}

function parseRetryAfterMs(headerValue: string | undefined, maxMs: number): number {
  if (!headerValue) return 500;
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(Number(trimmed) * 1000, maxMs);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(Math.max(0, dateMs - Date.now()), maxMs);
  }
  return 500;
}

export class ResumableFetcher {
  private readonly statePath: string;
  private readonly store: BlobStore;
  readonly allowLocal: boolean;
  private readonly allowsUrl?: (url: URL) => boolean;
  private readonly maxConcurrency: number;
  private readonly minIntervalMs: number;
  private readonly maxRetries: number;
  private readonly maxRetryAfterMs: number;
  private readonly timeoutMs: number;
  private readonly maxRedirects: number;
  private readonly userAgent: string;
  private nextSlotMs = 0;
  private stateEntries: Record<string, CrawlEntryState> = {};

  constructor(options: FetcherOptions) {
    this.statePath = join(options.rootDir, '_tools', 'state.json');
    this.store = options.store;
    this.allowLocal = options.allowLocal ?? false;
    this.allowsUrl = options.allowsUrl;
    this.maxConcurrency = options.maxConcurrency ?? 4;
    const rps = Math.max(1, options.maxRequestsPerSecond ?? 5);
    this.minIntervalMs = Math.ceil(1000 / rps);
    this.maxRetries = options.maxRetries ?? 2;
    this.maxRetryAfterMs = options.maxRetryAfterMs ?? 15_000;
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.maxRedirects = options.maxRedirects ?? 6;
    this.userAgent = options.userAgent ?? 'frontend-mirror-kit/0.1 (authorized-audit)';
  }

  async loadState(): Promise<void> {
    try {
      const raw = await readFile(this.statePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<CrawlState>;
      if (parsed.entries && typeof parsed.entries === 'object') {
        this.stateEntries = { ...parsed.entries };
      }
    } catch {
      this.stateEntries = {};
    }
  }

  async saveState(): Promise<void> {
    const state: CrawlState = { version: 1, entries: this.stateEntries };
    await writeJsonAtomic(this.statePath, state);
  }

  getEntry(url: string): CrawlEntryState | undefined {
    return this.stateEntries[url];
  }

  private async waitForRateLimit(): Promise<void> {
    const now = Date.now();
    const scheduled = Math.max(now, this.nextSlotMs);
    this.nextSlotMs = scheduled + this.minIntervalMs;
    const delay = scheduled - now;
    if (delay > 0) {
      await sleep(delay);
    }
  }

  private async fetchWithManualRedirects(startUrl: string, representation?: Record<string, string>, scope?: (url: URL) => boolean): Promise<{
    response: Response;
    finalUrl: string;
    redirectChain: string[];
    loginRedirect: boolean;
  }> {
    let current = startUrl;
    const redirectChain: string[] = [];
    for (let hop = 0; hop <= this.maxRedirects; hop++) {
      const parsed = assertUrlAllowed(current, this.allowLocal);
      if (this.allowsUrl?.(parsed) === false || scope?.(parsed) === false) throw new Error('Outside allowed asset origins');
      const res = await fetch(current, {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
        headers: { 'user-agent': this.userAgent, ...representation },
      });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (!location) {
          return { response: res, finalUrl: current, redirectChain, loginRedirect: false };
        }
        await res.body?.cancel();
        const nextUrl = normalizeUrl(location, current);
        if (!nextUrl) {
          throw new Error(`Invalid redirect location: ${location}`);
        }
        redirectChain.push(current);
        if (isLikelyLoginRedirect(nextUrl)) {
          return { response: res, finalUrl: nextUrl, redirectChain, loginRedirect: true };
        }
        current = nextUrl;
        continue;
      }
      return { response: res, finalUrl: current, redirectChain, loginRedirect: false };
    }
    throw new Error(`Too many redirects for ${startUrl}`);
  }

  async fetchOne(
    rawUrl: string,
    id: string,
    discoverySource: string,
    expectedSha256?: string,
    scope?: (url: URL) => boolean,
  ): Promise<{
    status: AssetStatus;
    record?: AssetRecord;
    skippedCached?: boolean;
    reason?: string;
  }> {
    const url = normalizeUrl(rawUrl);
    if (!url) {
      return { status: 'error', reason: `Invalid URL: ${rawUrl}` };
    }

    const prior = this.stateEntries[url];
    if (prior?.status === 'ok' && prior.record && prior.sha256 && (expectedSha256 === undefined || prior.sha256 === expectedSha256)) {
      const cached = prior.record;
      const allowed = [cached.url, ...cached.redirectChain, cached.finalUrl].every(raw => {
        const parsed = URL.parse(raw);
        return parsed && this.allowsUrl?.(parsed) !== false && scope?.(parsed) !== false;
      });
      if (allowed && cached.url === url && cached.sha256 === prior.sha256 && cached.blobPath === `blobs/${prior.sha256}` && await this.store.has(prior.sha256)) {
        return { status: 'ok', skippedCached: true, record: { ...cached, id, discoverySource } };
      }
    }

    let lastReason = 'unknown error';
    let lastStatus: AssetStatus = 'error';

    for (let attempt = 1; attempt <= this.maxRetries + 1; attempt++) {
      try {
        await this.waitForRateLimit();
        const { response, finalUrl, redirectChain, loginRedirect } = await this.fetchWithManualRedirects(url, undefined, scope);
        if (loginRedirect) {
          this.recordState(url, 'locked', attempt, response.status, undefined, `login redirect to ${finalUrl}`);
          return { status: 'locked', reason: `login redirect to ${finalUrl}` };
        }
        const headers = toHeadersRecord(response.headers);
        if (response.status >= 400) await response.body?.cancel();
        if (response.status === 401 || response.status === 403) {
          this.recordState(url, 'locked', attempt, response.status, undefined, `HTTP ${response.status}`);
          return { status: 'locked', reason: `HTTP ${response.status}` };
        }
        if (response.status === 404 || response.status === 410) {
          this.recordState(url, 'missing', attempt, response.status, undefined, `HTTP ${response.status}`);
          return { status: 'missing', reason: `HTTP ${response.status}` };
        }
        if (response.status === 429 || response.status >= 500) {
          lastReason = `HTTP ${response.status}`;
          lastStatus = 'error';
          if (attempt <= this.maxRetries) {
            const waitMs =
              response.status === 429
                ? parseRetryAfterMs(headers['retry-after'], this.maxRetryAfterMs)
                : Math.min(250 * attempt, 2000);
            await sleep(waitMs);
            continue;
          }
          break;
        }

        const rawBuf = new Uint8Array(await response.arrayBuffer());
        const contentLengthHeader = headers['content-length'];
        const declaredContentLength = contentLengthHeader && /^\d+$/.test(contentLengthHeader)
          ? Number(contentLengthHeader)
          : null;
        const contentType = inferMimeType(finalUrl, headers['content-type']);
        const check = validateCapturedAsset({
          url: finalUrl,
          status: response.status,
          contentType,
          bytes: rawBuf,
          declaredContentLength,
          contentEncoding: headers['content-encoding'],
        });
        if (!check.ok) {
          lastStatus = check.status;
          lastReason = check.reason ?? check.status;
          if (check.status === 'truncated' && attempt <= this.maxRetries) {
            await sleep(150 * attempt);
            continue;
          }
          this.recordState(url, check.status, attempt, response.status, undefined, check.reason);
          return { status: check.status, reason: check.reason };
        }

        if (expectedSha256 !== undefined && sha256Hex(rawBuf) !== expectedSha256) {
          this.recordState(url, 'corrupt', attempt, response.status, undefined, 'Expected SHA-256 mismatch');
          return { status: 'corrupt', reason: 'Expected SHA-256 mismatch' };
        }
        const stored = await this.store.put(rawBuf);
        const record: AssetRecord = {
          id,
          url,
          finalUrl,
          redirectChain,
          method: 'GET',
          status: response.status,
          contentType,
          resourceType: resourceKindFromMimeOrUrl(finalUrl, contentType),
          discoverySource,
          sourceTier: 'compiled module',
          sha256: stored.sha256,
          hashVerified: true,
          decodedBytes: stored.decodedBytes,
          blobPath: stored.blobPath,
          responseHeaders: headers,
          sourceMapAssetId: null,
        };
        this.recordState(url, 'ok', attempt, response.status, stored.sha256, undefined, record);
        return { status: 'ok', record };
      } catch (err) {
        lastReason = err instanceof Error ? err.message : String(err);
        lastStatus = 'error';
        if (lastReason.startsWith('Blocked private/loopback host') || lastReason === 'Outside allowed asset origins') {
          this.recordState(url, 'locked', attempt, undefined, undefined, lastReason);
          return { status: 'locked', reason: lastReason };
        }
        if (attempt <= this.maxRetries) {
          await sleep(150 * attempt);
          continue;
        }
      }
    }

    this.recordState(url, lastStatus, this.maxRetries + 1, undefined, undefined, lastReason);
    return { status: lastStatus, reason: lastReason };
  }

  private recordState(
    url: string,
    status: AssetStatus,
    attempts: number,
    httpStatus?: number,
    sha256?: string,
    reason?: string,
    record?: AssetRecord,
  ): void {
    this.stateEntries = {
      ...this.stateEntries,
      [url]: {
        url,
        status,
        attempts,
        httpStatus,
        sha256,
        reason,
        updatedAt: new Date().toISOString(),
        record,
      },
    };
  }

  async fetchBatch(
    urls: readonly string[],
    idStart: number,
    discoverySource: string,
    scope?: (url: URL) => boolean,
  ): Promise<FetchBatchResult> {
    const unique = Array.from(new Set(urls.map((u) => normalizeUrl(u)).filter((u): u is string => Boolean(u))));
    const records: AssetRecord[] = [];
    const cachedRecords: AssetRecord[] = [];
    let skippedCached = 0;
    let rejectedSpaFallbacks = 0;
    let lockedSkipped = 0;
    let errors = 0;
    let cursor = 0;

    const worker = async (): Promise<void> => {
      while (cursor < unique.length) {
        const idx = cursor++;
        const url = unique[idx]!;
        const id = `asset-${String(idStart + idx).padStart(4, '0')}`;
        const res = await this.fetchOne(url, id, discoverySource, undefined, scope);
        if (res.skippedCached) {
          skippedCached++;
          if (res.record) cachedRecords.push(res.record);
        } else if (res.status === 'ok' && res.record) {
          records.push(res.record);
        } else if (res.status === 'spa-fallback') {
          rejectedSpaFallbacks++;
        } else if (res.status === 'locked') {
          lockedSkipped++;
        } else {
          errors++;
        }
      }
    };

    const workers = Array.from({ length: Math.min(this.maxConcurrency, Math.max(1, unique.length)) }, () => worker());
    await Promise.all(workers);
    await this.saveState();

    return {
      records,
      cachedRecords,
      skippedCached,
      rejectedSpaFallbacks,
      lockedSkipped,
      errors,
      entries: { ...this.stateEntries },
    };
  }

  async verifyDoubleFetch(assets: readonly AssetRecord[], sampleLimit = 200): Promise<{
    checked: number;
    matched: number;
    mismatchedUrls: string[];
  }> {
    const candidates = assets.filter((a) => a.method === 'GET' && a.status === 200);
    const chosen = candidates.length <= sampleLimit ? candidates : candidates.slice(0, sampleLimit);
    let matched = 0;
    const mismatchedUrls: string[] = [];
    for (const asset of chosen) {
      try {
        await this.waitForRateLimit();
        const selectors = asset.varyBy && variantHeaders(Object.keys(asset.varyBy).join(','), asset.varyBy);
        const { response, loginRedirect } = await this.fetchWithManualRedirects(asset.finalUrl, selectors);
        if (loginRedirect || !response.ok) {
          mismatchedUrls.push(asset.finalUrl);
          continue;
        }
        const buf = new Uint8Array(await response.arrayBuffer());
        if (sha256Hex(buf) === asset.sha256) {
          matched++;
        } else {
          mismatchedUrls.push(asset.finalUrl);
        }
      } catch {
        mismatchedUrls.push(asset.finalUrl);
      }
    }
    return { checked: chosen.length, matched, mismatchedUrls };
  }
}
