import { join } from 'node:path';
import { captureMotion } from './reconstruct-motion.ts';
import { accessBarrier, assetScope } from './capture-policy.ts';
import { chromium, type Browser, type CDPSession, type Page, type Request, type Response } from 'playwright';
import { BlobStore, checkStoredAssets } from './blob-store.ts';
import { discoverAndFetch, extractRoutesFromSitemap, isPageRoute, parseRobotsSitemaps } from './discover.ts';
import { ResumableFetcher } from './fetcher.ts';
import { captureResponsiveEvidence, captureSemantics, profileContext, validateProfiles, type ResponsiveEvidence } from './profiles.ts';
import { capturePresentation } from './presentation.ts';
import { navigateAndSettle, settleSelectedImages } from './navigation.ts';
import { variantHeaders } from './variants.ts';
import { exploreControls } from './explore.ts';
import { recoveredImage, trackImageCancellations } from './image-requests.ts';
import { captureEmbedded, collectPageLinks } from './embedded.ts';
import { renderStaticHtml } from './static-export.ts';
import { performSafeScrollSweep, sweepPanels, validatePanelBudget, type PanelEvidence } from './scroll.ts';
export { performSafeScrollSweep } from './scroll.ts';
import { decodeDocument, inferMimeType, resourceKindFromMimeOrUrl, validateCapturedAsset } from './integrity.ts';
import type {
  AccessBlock,
  ApiMockRecord,
  AssetRecord,
  AxNodeRecord,
  ComputedStyleSample,
  InteractionDomDiff,
  InteractionRecord,
  InteractionStateSnapshot,
  LayoutBoxRecord,
  Manifest,
  RightsMode,
  RouteCaptureArtifacts,
  ScrollSample,
  ViewportSpec,
} from './types.ts';
import {
  assertUrlAllowed,
  canonicalJsonString,
  normalizeUrl,
  sha256Hex,
  slugifyRoute,
  sortQueryParams,
  toHeadersRecord,
  writeFileAtomic,
  writeJsonAtomic,
} from './utils.ts';

export const DEFAULT_VIEWPORTS: readonly ViewportSpec[] = [
  { name: 'desktop', width: 1440, height: 900, deviceScaleFactor: 1 },
  { name: 'mobile', width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
];

export interface CaptureOptions {
  readonly url: string;
  readonly outDir: string;
  readonly rightsMode?: RightsMode;
  readonly rightsNotes?: string;
  readonly maxRoutes?: number;
  readonly maxScrollSteps?: number;
  readonly maxPanelSteps?: number;
  readonly staticExport?: boolean;
  readonly maxSafeClicks?: number;
  readonly exploreInteractions?: boolean;
  readonly allowLocal?: boolean;
  readonly includeExternalAssets?: boolean;
  readonly assetOrigins?: readonly string[];
  readonly runStaticDiscovery?: boolean;
  readonly maxTotalAssets?: number;
  readonly verifyStaticHashes?: boolean;
  readonly viewports?: readonly ViewportSpec[];
}

function collectRedirectChain(req: Request): string[] {
  const chain: string[] = [];
  let prev = req.redirectedFrom();
  while (prev) {
    chain.unshift(prev.url());
    prev = prev.redirectedFrom();
  }
  return chain;
}

function detectHydrationKind(html: string): string {
  if (html.includes('self.__next_f.push')) return 'nextjs-app-router-rsc';
  if (html.includes('id="__NEXT_DATA__"')) return 'nextjs-pages';
  if (html.includes('id="__NUXT_DATA__"') || html.includes('/_nuxt/')) return 'nuxt';
  if (html.includes('/_app/immutable/')) return 'sveltekit';
  if (html.includes('__vite__mapDeps') || html.includes('/@vite/client')) return 'vite';
  return 'static-or-csr';
}

function parseGraphQlPayload(postData: string | null): { operationName?: string; variablesSha256?: string } {
  if (!postData) return {};
  try {
    const parsed = JSON.parse(postData) as { operationName?: unknown; variables?: unknown };
    if (typeof parsed.operationName !== 'string' || !parsed.operationName) return {};
    return {
      operationName: parsed.operationName,
      variablesSha256: sha256Hex(canonicalJsonString(parsed.variables ?? {})),
    };
  } catch {
    return {};
  }
}

async function sampleComputedStyles(page: Page): Promise<ComputedStyleSample[]> {
  return page.evaluate(() => {
    const selectors = 'body, h1, h2, h3, h4, p, a, button, input, nav, header, footer, main, [role="button"]';
    const els = Array.from(document.querySelectorAll(selectors)).slice(0, 120);
    return els.map((el) => {
      const s = window.getComputedStyle(el);
      return {
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute('role') ?? '',
        color: s.color,
        backgroundColor: s.backgroundColor,
        borderColor: s.borderColor,
        fontFamily: s.fontFamily,
        fontSize: s.fontSize,
        fontWeight: s.fontWeight,
        lineHeight: s.lineHeight,
        letterSpacing: s.letterSpacing,
        borderRadius: s.borderRadius,
        boxShadow: s.boxShadow,
        padding: s.padding,
        maxWidth: s.maxWidth,
      };
    });
  });
}

export async function captureLayoutBoxes(page: Page): Promise<LayoutBoxRecord[]> {
  // Use the same finite animation endpoint as screenshot({ animations: 'disabled' }).
  await page.evaluate(async () => {
    for (const animation of document.getAnimations()) {
      if (animation.playState !== 'running' || !Number.isFinite(animation.effect?.getComputedTiming().endTime)) continue;
      try { animation.finish(); } catch { /* Scroll timelines may have no time-based endpoint. */ }
    }
    await document.fonts.ready;
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
  return page.evaluate(() => {
    const targets = Array.from(
      document.querySelectorAll('header, nav, main, footer, h1, h2, section, article, button, [role="banner"], [role="navigation"], [role="main"], [role="contentinfo"]'),
    );
    return targets
      .map((el, idx) => {
        const r = el.getBoundingClientRect();
        const s = window.getComputedStyle(el);
        const tag = el.tagName.toLowerCase();
        const idPart = el.id ? `#${el.id}` : '';
        return {
          selector: idPart ? `${tag}${idPart}` : `${tag}:nth-match-${idx}`,
          tag,
          role: el.getAttribute('role') ?? '',
          textPreview: (el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 60),
          x: Math.round(r.x),
          y: Math.round(r.y),
          width: Math.round(r.width),
          height: Math.round(r.height),
          display: s.display,
          position: s.position,
          gridTemplateColumns: s.gridTemplateColumns,
          gap: s.gap,
          zIndex: s.zIndex,
        };
      })
      .filter((b) => b.width > 0 && b.height > 0);
  });
}

async function capturePrunedAxTree(cdp: CDPSession): Promise<AxNodeRecord[]> {
  try {
    const res = (await cdp.send('Accessibility.getFullAXTree')) as {
      nodes?: {
        nodeId: string;
        parentId?: string;
        ignored?: boolean;
        role?: { value?: string };
        name?: { value?: string };
        properties?: { name: string; value?: { value?: unknown } }[];
      }[];
    };
    const nodes = res.nodes ?? [];
    const depthMap = new Map<string, number>();
    const out: AxNodeRecord[] = [];
    for (const node of nodes) {
      if (node.ignored) continue;
      const role = String(node.role?.value ?? '');
      const name = String(node.name?.value ?? '').trim().slice(0, 120);
      if (role === 'none' || role === 'generic' || role === 'InlineTextBox') continue;
      const depth = node.parentId ? (depthMap.get(node.parentId) ?? 0) + 1 : 0;
      depthMap.set(node.nodeId, depth);
      const states = (node.properties ?? [])
        .filter((p) => ['expanded', 'selected', 'checked', 'disabled', 'pressed', 'level'].includes(p.name))
        .map((p) => `${p.name}=${String(p.value?.value ?? '')}`);
      out.push({ role, name, states, depth });
      if (out.length >= 400) break;
    }
    return out;
  } catch {
    return [];
  }
}

async function snapshotInteractionState(page: Page): Promise<InteractionStateSnapshot> {
  return page.evaluate(() => {
    const rawLines = (document.body?.innerText ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/\s+/g, ' ').slice(0, 120))
      .filter(Boolean);
    const uniqueLines = Array.from(new Set(rawLines)).slice(0, 200);
    return {
      url: window.location.href,
      title: document.title,
      expandedCount: document.querySelectorAll('[aria-expanded="true"], details[open]').length,
      selectedCount: document.querySelectorAll('[aria-selected="true"]').length,
      openDialogCount: document.querySelectorAll('dialog[open], [role="dialog"]:not([hidden])').length,
      visibleTextLines: uniqueLines,
    };
  });
}

function diffInteractionStates(
  before: InteractionStateSnapshot,
  after: InteractionStateSnapshot,
): InteractionDomDiff {
  const beforeSet = new Set(before.visibleTextLines);
  const afterSet = new Set(after.visibleTextLines);
  return {
    urlChanged: before.url !== after.url,
    titleChanged: before.title !== after.title,
    expandedDelta: after.expandedCount - before.expandedCount,
    selectedDelta: after.selectedCount - before.selectedCount,
    openDialogDelta: after.openDialogCount - before.openDialogCount,
    addedText: after.visibleTextLines.filter((line) => !beforeSet.has(line)).slice(0, 15),
    removedText: before.visibleTextLines.filter((line) => !afterSet.has(line)).slice(0, 15),
  };
}

export async function performSafeInteractions(
  page: Page,
  maxClicks: number,
  getSeenCount: () => number,
  getNewUrlsSince: (idx: number) => string[],
  expected?: readonly InteractionRecord[],
  onState?: (index: number) => Promise<string | undefined>,
  explore = expected?.[0]?.selector.startsWith('control:') ?? false,
): Promise<InteractionRecord[]> {
  if (!maxClicks) return [];
  if (explore) {
    return exploreControls(page, maxClicks, expected, async () => {
      const before = await snapshotInteractionState(page);
      const count = getSeenCount();
      return { beforeUrl: before.url, complete: async () => {
        const after = await snapshotInteractionState(page);
        return { afterUrl: after.url, triggeredUrls: getNewUrlsSince(count), stateDiff: diffInteractionStates(before, after) };
      } };
    }, onState);
  }
  const interactions: InteractionRecord[] = [];
  const selectors = '[role="tab"], details > summary, [aria-expanded="false"]';
  const controls = await page.locator(selectors).elementHandles();
  const count = controls.length;

  for (let i = 0; i < count; i++) {
    if (interactions.length >= maxClicks) break;
    const loc = controls[i]!;
    const selector = `${selectors}:nth(${i})`;
    const reference = expected?.[interactions.length];
    if (expected && reference?.selector !== selector) continue;
    let interaction: InteractionRecord;
    try {
      const visible = await loc.isVisible();
      if (!visible) continue;
      const meta = await loc.evaluate((el) => {
        if (!(el instanceof Element)) return { skip: true, tag: '', label: '' };
        const insideUnsafeForm = Boolean(el.closest('form, a[href]') || el.hasAttribute('form'));
        const text = (el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 60);
        const unsafeWord = /\b(?:logout|log out|sign out|delete|remove|submit|purchase|buy|checkout|pay)\b/i.test(text);
        return {
          skip: insideUnsafeForm || unsafeWord,
          tag: el.tagName.toLowerCase(),
          label: text,
        };
      });
      if (meta.skip || (reference && (reference.action !== 'click' || reference.label !== (meta.label || meta.tag)))) continue;
      const beforeSnap = await snapshotInteractionState(page);
      const beforeCount = getSeenCount();
      await loc.click({ timeout: 1000 });
      await page.waitForTimeout(200);
      const afterSnap = await snapshotInteractionState(page);
      interaction = {
        action: 'click',
        selector,
        label: meta.label || meta.tag,
        beforeUrl: beforeSnap.url,
        afterUrl: afterSnap.url,
        triggeredUrls: getNewUrlsSince(beforeCount),
        stateDiff: diffInteractionStates(beforeSnap, afterSnap),
      };
    } catch {
      // Non-fatal: element may detach or overlay during exploration
      continue;
    }
    interactions.push({ ...interaction, screenshot: await onState?.(interactions.length) });
  }
  return interactions;
}

async function seedRoutesFromRobotsAndSitemap(
  targetOrigin: string,
  fetcher: ResumableFetcher,
  store: BlobStore,
  assets: AssetRecord[],
  routeQueue: string[],
): Promise<boolean> {
  let robotsTxtChecked = false;
  const knownAssets = new Set(assets.map((a) => a.finalUrl));
  const sitemapQueue: string[] = [];
  const seenSitemaps = new Set<string>();
  const addSitemap = (url: string): void => {
    if (!seenSitemaps.has(url) && seenSitemaps.size < 4) {
      seenSitemaps.add(url);
      sitemapQueue.push(url);
    }
  };

  const robotsUrl = `${targetOrigin}/robots.txt`;
  const robotsRes = await fetcher.fetchOne(robotsUrl, `asset-seed-robots`, 'robots-seed');
  if (robotsRes.status === 'ok' && robotsRes.record) {
    if (!knownAssets.has(robotsRes.record.finalUrl)) {
      assets.push(robotsRes.record);
      knownAssets.add(robotsRes.record.finalUrl);
    }
    try {
      const txt = (await store.getByBlobPath(robotsRes.record.blobPath)).toString('utf8');
      robotsTxtChecked = robotsRes.record.contentType.startsWith('text/plain');
      for (const sm of parseRobotsSitemaps(txt, targetOrigin)) addSitemap(sm);
    } catch {
      // Ignore unreadable robots.txt
    }
  }
  addSitemap(`${targetOrigin}/sitemap.xml`);

  let seq = 1;
  while (sitemapQueue.length > 0 && routeQueue.length < 100) {
    const smUrl = sitemapQueue.shift()!;
    const smRes = await fetcher.fetchOne(smUrl, `asset-seed-sitemap-${seq++}`, 'sitemap-seed');
    if (smRes.status !== 'ok' || !smRes.record) continue;
    if (!knownAssets.has(smRes.record.finalUrl)) {
      assets.push(smRes.record);
      knownAssets.add(smRes.record.finalUrl);
    }
    try {
      const xml = (await store.getByBlobPath(smRes.record.blobPath)).toString('utf8');
      const parsed = extractRoutesFromSitemap(xml, targetOrigin);
      for (const nested of parsed.nestedSitemaps) addSitemap(nested);
      for (const r of parsed.routes) {
        if (!routeQueue.includes(r) && routeQueue.length < 100) {
          routeQueue.push(r);
        }
      }
    } catch {
      // Ignore malformed sitemap
    }
  }
  return robotsTxtChecked;
}

export async function captureSite(options: CaptureOptions): Promise<Manifest> {
  const allowLocal = options.allowLocal ?? false;
  const startUrl = normalizeUrl(options.url);
  if (!startUrl) {
    throw new Error(`Invalid target URL: ${options.url}`);
  }
  const targetOrigin = assertUrlAllowed(startUrl, allowLocal).origin;
  const scope = assetScope(targetOrigin, options.assetOrigins, options.includeExternalAssets, allowLocal);
  const accessBlocks: AccessBlock[] = [];
  const viewports = validateProfiles(options.viewports ?? DEFAULT_VIEWPORTS);
  const maxRoutes = options.maxRoutes ?? 5;
  const maxScrollSteps = options.maxScrollSteps ?? 12;
  const maxPanelSteps = validatePanelBudget(options.maxPanelSteps ?? Math.min(12, maxScrollSteps));
  const maxSafeClicks = options.maxSafeClicks ?? 8;
  if (!Number.isSafeInteger(maxSafeClicks) || maxSafeClicks < 0) throw new Error('Invalid maxSafeClicks');
  if (!Number.isSafeInteger(maxRoutes) || maxRoutes < 1) throw new Error('Invalid maxRoutes');
  if (options.maxTotalAssets !== undefined && (!Number.isSafeInteger(options.maxTotalAssets) || options.maxTotalAssets < 1)) throw new Error('Invalid maxTotalAssets');
  if (!Number.isSafeInteger(maxScrollSteps) || maxScrollSteps < 0) throw new Error('Invalid maxScrollSteps');
  if (options.rightsMode !== undefined && !['owner', 'licensed', 'study'].includes(options.rightsMode)) throw new Error('Invalid rights mode');
  if (options.staticExport && options.rightsMode !== 'licensed' && options.rightsMode !== 'owner') {
    throw new Error('--static-export requires --rights owner or licensed');
  }
  const store = new BlobStore(options.outDir);

  const assets: AssetRecord[] = [];
  const apiMocks: { mock: ApiMockRecord; assetIndex: number }[] = [];
  const seenAssetKeys = new Map<string, Map<string, number>>();
  const recordedUrlsOrder: string[] = [];
  const inFlight: Promise<void>[] = [];
  const runtimeFailures: { url: string; reason: string; viewport: string }[] = [];
  const cancellations: { viewport: string; counts: Map<string, number>; headers: ReturnType<typeof trackImageCancellations> }[] = [];
  const drain = async () => {
    while (inFlight.length) await Promise.all(inFlight.splice(0));
  };
  let rejectedSpaFallbacks = 0;
  let lockedSkipped = 0;
  let errors = 0;
  let assetSeq = 1;
  let apiSeq = 1;

  const browser: Browser = await chromium.launch({ headless: true, args: ['--disable-gpu'] });
  try {
    const primaryVersion = browser.version();
    const context = await browser.newContext(profileContext(viewports[0]!));

    await context.addInitScript(() => {
      try {
        performance.setResourceTimingBufferSize(5000);
      } catch {
        // Ignore unsupported browsers
      }
      const win = window as unknown as { __mirrorHistoryLog?: string[] };
      win.__mirrorHistoryLog = [];
      const origPush = history.pushState.bind(history);
      history.pushState = function (data, unused, url) {
        if (url) win.__mirrorHistoryLog?.push(String(url));
        return origPush(data, unused, url);
      };
    });

    const page = await context.newPage();
    const readResponseBody = async (response: Response) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([response.body(), new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Response body deadline')), 12_000);
        })]);
      } finally { clearTimeout(timer); }
    };
    const captureResponse = async (res: Response, viewport: string): Promise<void> => {
      const req = res.request();
      const rawUrl = res.url();
      const normUrl = normalizeUrl(rawUrl);
      if (!normUrl) return;
      const reqHeaders = req.headers();
      const isRsc = reqHeaders['rsc'] === '1';
      const method = req.method().toUpperCase();
      if (!scope.records(req)) return;
      recordedUrlsOrder.push(normUrl);

      const headers = toHeadersRecord(res.headers());
      const contentType = inferMimeType(normUrl, headers['content-type']);
      const status = res.status();
      if (status === 401 || status === 403) {
        runtimeFailures.push({ url: normUrl, reason: `HTTP ${status}`, viewport });
        lockedSkipped++;
        return;
      }
      if ((status >= 300 && status < 400) || method === 'HEAD') {
        return;
      }

      let bodyBytes: Uint8Array;
      try {
        bodyBytes = status === 204 || status === 205 ? new Uint8Array() : await readResponseBody(res);
      } catch {
        runtimeFailures.push({ url: normUrl, reason: 'Response body unavailable', viewport });
        errors++;
        return;
      }

      const check = validateCapturedAsset({
        requestType: req.resourceType(),
        url: normUrl,
        status,
        contentType,
        bytes: bodyBytes,
        declaredContentLength: Number(headers['content-length']),
        contentEncoding: headers['content-encoding'],
      });
      if (!check.ok) {
        runtimeFailures.push({ url: normUrl, reason: check.reason ?? check.status, viewport });
        if (check.status === 'spa-fallback') rejectedSpaFallbacks++;
        else if (check.status === 'locked') lockedSkipped++;
        else errors++;
        return;
      }

      const stored = await store.put(bodyBytes);
      const kind = resourceKindFromMimeOrUrl(normUrl, contentType, isRsc);
      const viaFetch = req.resourceType() === 'xhr' || req.resourceType() === 'fetch';
      const resourceType = viaFetch && ['fetch', 'other', 'document'].includes(kind)
        ? (req.resourceType() === 'xhr' ? 'xhr' : 'fetch') : kind;

      const postData = method === 'POST' || method === 'PUT' || method === 'PATCH' ? req.postData() : null;
      const gql = parseGraphQlPayload(postData);
      // Chromium can add Accept after Playwright's initial request event.
      // Resolve only the supported Vary selectors from the completed request.
      const varyBy = variantHeaders(headers.vary, reqHeaders);
      if (varyBy) {
        for (const field of Object.keys(varyBy)) {
          varyBy[field] = (await req.headerValue(field)) ?? varyBy[field]!;
        }
      }
      const dedupeKey = JSON.stringify([method, normUrl, isRsc, gql.operationName, gql.variablesSha256, varyBy]);
      const bodies = seenAssetKeys.get(dedupeKey) ?? new Map<string, number>();
      const responseKey = `${status}:${stored.sha256}`;
      const previous = bodies.get(responseKey);
      if (previous !== undefined && assets[previous]!.observedIn?.includes(viewport)) return;
      if ([...bodies.values()].some(i => assets[i]!.observedIn?.includes(viewport))) {
        runtimeFailures.push({ url: normUrl, viewport, reason: 'Multiple response bodies share one replay key' });
      }
      if (previous !== undefined) {
        const asset = assets[previous]!;
        assets[previous] = { ...asset, observedIn: [...(asset.observedIn ?? []), viewport] };
        return;
      }
      bodies.set(responseKey, assets.length);
      seenAssetKeys.set(dedupeKey, bodies);

      const id = `asset-${String(assetSeq++).padStart(4, '0')}`;
      const record: AssetRecord = {
        id,
        url: req.redirectedFrom()?.url() ? (normalizeUrl(req.redirectedFrom()!.url()) ?? normUrl) : normUrl,
        finalUrl: normUrl,
        redirectChain: collectRedirectChain(req),
        method,
        status,
        contentType,
        resourceType,
        discoverySource: 'runtime-navigation',
        observedIn: [viewport],
        varyBy,
        sourceTier: 'compiled module',
        sha256: stored.sha256,
        hashVerified: true,
        decodedBytes: stored.decodedBytes,
        blobPath: stored.blobPath,
        responseHeaders: headers,
        sourceMapAssetId: null,
        isRsc,
      };
      assets.push(record);

      const isApi =
        isRsc ||
        resourceType === 'fetch' ||
        resourceType === 'xhr' ||
        contentType.toLowerCase().includes('application/json') ||
        method === 'POST';

      if (isApi && resourceType !== 'sourcemap' && resourceType !== 'manifest') {
        const u = new URL(normUrl);
        const mockId = `api-${String(apiSeq++).padStart(4, '0')}`;
        const assetIndex = assets.length - 1;
        const ext = contentType.toLowerCase().includes('json') ? 'json' : 'txt';
        const mockLabel = gql.operationName && /^[_A-Za-z][_A-Za-z0-9]{0,63}$/.test(gql.operationName) ? `${gql.operationName}-${mockId}` : mockId;
        const fixturePath = `rebuild-pack/api/mocks/${mockLabel}.${ext}`;
        await writeFileAtomic(join(options.outDir, fixturePath), bodyBytes);
        const mock: ApiMockRecord = {
          id: mockId,
          varyBy,
          method,
          url: normUrl,
          matchKey: {
            pathname: u.pathname,
            sortedQuery: sortQueryParams(u),
            isRsc,
            graphqlOperation: gql.operationName,
            variablesSha256: gql.variablesSha256,
          },
          status,
          contentType,
          blobPath: stored.blobPath,
          sha256: stored.sha256,
          fixturePath,
        };
        apiMocks.push({ mock, assetIndex });
      }
    };

    const attachRecorder = async (target: Page, viewport: string): Promise<CDPSession> => {
      const session = await target.context().newCDPSession(target);
      const counts = new Map<string, number>();
      cancellations.push({ viewport, counts, headers: trackImageCancellations(session) });
      await session.send('Network.enable', {
        maxTotalBufferSize: 512 * 1024 * 1024,
        maxResourceBufferSize: 64 * 1024 * 1024,
        maxPostDataSize: 10 * 1024 * 1024,
      });
      await session.send('Network.setCacheDisabled', { cacheDisabled: true });
      target.on('response', res => {
        inFlight.push(captureResponse(res, viewport).catch(err => {
          errors++;
          runtimeFailures.push({ url: res.url(), viewport, reason: err instanceof Error ? err.message : String(err) });
        }));
      });
      target.on('requestfailed', req => {
        const url = normalizeUrl(req.url());
        if (!url || !scope.records(req)) return;
        if (req.method() === 'GET' && req.resourceType() === 'image' && req.failure()?.errorText === 'net::ERR_ABORTED') {
          counts.set(url, (counts.get(url) ?? 0) + 1);
          return;
        }
        errors++;
        runtimeFailures.push({ url, viewport, reason: req.failure()?.errorText ?? 'Request failed' });
      });
      return session;
    };
    const cdp = await attachRecorder(page, viewports[0]!.name);

    const routeQueue: string[] = [startUrl];
    const visitedRoutes = new Set<string>();
    const routes: RouteCaptureArtifacts[] = [];
    const allStyleSamples: ComputedStyleSample[] = [];
    const responsive: (ResponsiveEvidence & { viewport: string; slug: string; styles: ComputedStyleSample[] })[] = [];
    const recordEncoding = async (target: Page, viewport: string) => {
      const encoding = await target.evaluate(() => document.characterSet);
      const finalUrl = normalizeUrl(target.url());
      const index = assets.findIndex(a => a.resourceType === 'document' && a.finalUrl === finalUrl && a.observedIn?.includes(viewport));
      if (index >= 0) assets[index] = { ...assets[index]!, documentEncoding: encoding };
    };
    const seedFetcher = new ResumableFetcher({
      allowsUrl: scope.allows,
      rootDir: options.outDir,
      store,
      allowLocal,
      maxConcurrency: 2,
      maxRequestsPerSecond: allowLocal ? 50 : 5,
    });
    await seedFetcher.loadState();
    const robotsTxtChecked = await seedRoutesFromRobotsAndSitemap(targetOrigin, seedFetcher, store, assets, routeQueue);
    const queued = new Set(routeQueue);
    let routeLimitReached = queued.size > maxRoutes;
    const incompleteScrolls: { routeSlug: string; viewport: string; steps: number; timedOut?: boolean }[] = [];
    const incompletePanels: { routeSlug: string; viewport: string; count: number }[] = [];
    const incompleteEmbedded: { routeSlug: string; viewport: string; inaccessibleFrames: number; omittedRoots: number; truncated: number }[] = [];
    const collectRoutes = async (target: Page) => {
      if (routeLimitReached || new URL(target.url()).origin !== targetOrigin) return;
      // Browser-resolved hrefs respect the document base, redirects and client-side navigation.
      const links = await collectPageLinks(target);
      for (const href of links) {
        const url = normalizeUrl(href);
        if (!url || queued.has(url) || !isPageRoute(url, targetOrigin)) continue;
        if (queued.size >= maxRoutes) {
          routeLimitReached = true;
          break;
        }
        queued.add(url);
        routeQueue.push(url);
      }
    };

    const blocked = async (target: Page, requested: string, routeSlug: string, viewport: string, status?: number) => {
      if (accessBlocks.some(b => b.routeSlug === routeSlug && b.viewport === viewport)) return true;
      const reason = await accessBarrier(target, requested, status);
      if (reason) accessBlocks.push({ routeSlug, viewport, reason });
      return !!reason;
    };

    const sweep = async (target: Page, routeSlug: string, viewport: string, scroll: Record<string, ScrollSample[]>, requested: string, status?: number) => {
      const base = `rebuild-pack/routes/${routeSlug}/panels/${viewport}`;
      const path = `${base}.json`;
      if (await blocked(target, requested, routeSlug, viewport, status)) {
        await writeJsonAtomic(join(options.outDir, path), { version: 2, budget: 0, panelCount: 0, unfinished: 0, samples: [] } satisfies PanelEvidence);
        return path;
      }
      await collectRoutes(target);
      const frames: ScrollSample[] = [];
      if (options.exploreInteractions) scroll[viewport] = frames;
      const { steps, reachedBottom, timedOut } = await performSafeScrollSweep(target, maxScrollSteps, async () => {
        await collectRoutes(target);
        if (!options.exploreInteractions) return;
        const top = await target.evaluate(() => window.scrollY);
        const screenshot = `rebuild-pack/routes/${routeSlug}/scroll/${viewport}-${frames.length}.png`;
        await target.screenshot({ path: join(options.outDir, screenshot), animations: 'disabled', timeout: 120_000 });
        frames.push({ top, screenshot });
      });
      if (!reachedBottom || timedOut) incompleteScrolls.push({ routeSlug, viewport, steps, ...(timedOut && { timedOut }) });
      const samples: PanelEvidence['samples'] = [];
      const stats = await sweepPanels(target, maxPanelSteps, async (sample, image) => {
        await collectRoutes(target);
        const screenshot = `${base}-${samples.length}.png`;
        await writeFileAtomic(join(options.outDir, screenshot), image);
        samples.push({ ...sample, screenshot });
      });
      if (stats.unfinished) incompletePanels.push({ routeSlug, viewport, count: stats.unfinished });
      for (const panel of stats.timedOutPanels ?? []) {
        runtimeFailures.push({ url: requested, viewport, reason: `Panel ${panel} screenshot timeout` });
        errors++;
      }
      await writeJsonAtomic(join(options.outDir, path), { version: 2, budget: maxPanelSteps, ...stats, samples } satisfies PanelEvidence);
      return path;
    };

    while (routeQueue.length > 0 && visitedRoutes.size < maxRoutes) {
      const routeUrl = routeQueue.shift()!;
      if (visitedRoutes.has(routeUrl)) continue;
      visitedRoutes.add(routeUrl);

      const baseSlug = slugifyRoute(routeUrl);
      let slug = baseSlug;
      for (let n = 2; routes.some(route => route.slug === slug); n++) slug = `${baseSlug}-${n}`;
      await page.setViewportSize({ width: viewports[0]!.width, height: viewports[0]!.height });
      const { response: navigation } = await navigateAndSettle(page, routeUrl, 30_000);
      await page.evaluate(() => document.fonts.ready).catch(() => undefined);
      await page.waitForTimeout(250);

      const panelsByViewport: Record<string, string> = {};
      const scrollByViewport: Record<string, ScrollSample[]> = {};
      panelsByViewport[viewports[0]!.name] = await sweep(page, slug, viewports[0]!.name, scrollByViewport, routeUrl, navigation?.status());
      await drain();

      // Capture clean initial-state artifacts BEFORE clicking interactive controls
      // so baseline screenshots, layout boxes, and AX tree match fresh offline reloads.
      await recordEncoding(page, viewports[0]!.name);
      const postJsDom = await page.content();
      const docAsset =
        assets.find((a) => a.resourceType === 'document' && !a.isRsc && (a.finalUrl === routeUrl || a.url === routeUrl)) ??
        null;
      const rawHtml = docAsset
        ? decodeDocument(await store.getByBlobPath(docAsset.blobPath), docAsset)
        : postJsDom;

      const rawHtmlPath = `raw/${slug}.html`;
      const postJsDomPath = `raw/${slug}.postjs.html`;
      await writeFileAtomic(join(options.outDir, rawHtmlPath), rawHtml);
      await writeFileAtomic(join(options.outDir, postJsDomPath), postJsDom);

      const a11yTree = await capturePrunedAxTree(cdp);
      const a11yPath = `rebuild-pack/routes/${slug}/a11y-tree.json`;
      await writeJsonAtomic(join(options.outDir, a11yPath), a11yTree);

      const layoutBoxesByViewport: Record<string, LayoutBoxRecord[]> = {};
      const screenshots: Record<string, string> = {};
      const interactionsByViewport: Record<string, string> = {};
      const semanticsByViewport: Record<string, string> = {};
      const embeddedByViewport: Record<string, string> = {};
      const motionByViewport: Record<string, string> = {};
      const presentationByViewport: Record<string, string> = {};
      const staticByViewport: Record<string, { path: string; warnings: string[] }> = {};
      const postJsDomByViewport: Record<string, string> = {};
      const routeDir = `rebuild-pack/routes/${slug}`;

      for (const vp of viewports) {
        const needsSeparateContext = vp !== viewports[0];

        const targetCtx = needsSeparateContext ? await browser.newContext(profileContext(vp)) : context;
        const targetPage = needsSeparateContext ? await targetCtx.newPage() : page;

        try {
          if (needsSeparateContext) {
            await attachRecorder(targetPage, vp.name);
            const { response } = await navigateAndSettle(targetPage, routeUrl, 30_000);
            panelsByViewport[vp.name] = await sweep(targetPage, slug, vp.name, scrollByViewport, routeUrl, response?.status());
          } else {
            await targetPage.setViewportSize({ width: vp.width, height: vp.height });
          }
          await targetPage.evaluate(() => document.fonts.ready).catch(() => undefined);
          await targetPage.evaluate(() => window.scrollTo(0, 0));
          await targetPage.waitForTimeout(150);

          if (needsSeparateContext) {
            await drain();
            await recordEncoding(targetPage, vp.name);
            const path = `raw/${slug}.${vp.name}.postjs.html`;
            await writeFileAtomic(join(options.outDir, path), await targetPage.content());
            postJsDomByViewport[vp.name] = path;
          } else {
            postJsDomByViewport[vp.name] = postJsDomPath;
          }
          const restricted = await blocked(targetPage, routeUrl, slug, vp.name);
          if (!restricted) await collectRoutes(targetPage);
          const embedded = await captureEmbedded(targetPage);
          const { inaccessibleFrames, omittedRoots } = embedded;
          const truncated = embedded.roots.filter(root => root.truncated).length;
          if (inaccessibleFrames || omittedRoots || truncated) {
            incompleteEmbedded.push({ routeSlug: slug, viewport: vp.name, inaccessibleFrames, omittedRoots, truncated });
          }
          const embeddedPath = `${routeDir}/embedded-${vp.name}.json`;
          await writeJsonAtomic(join(options.outDir, embeddedPath), embedded);
          embeddedByViewport[vp.name] = embeddedPath;
          if (options.rightsMode === 'owner' || options.rightsMode === 'licensed') {
            const path = `${routeDir}/motion-${vp.name}.json`;
            await writeJsonAtomic(join(options.outDir, path), await captureMotion(targetPage));
            motionByViewport[vp.name] = path;
            if (!restricted) {
              const evidence = `${routeDir}/presentation-${vp.name}.json`;
              await writeJsonAtomic(join(options.outDir, evidence), await capturePresentation(targetPage));
              presentationByViewport[vp.name] = evidence;
            }
          }
          if (options.staticExport && !restricted) {
            await drain();
            const { html, warnings } = await renderStaticHtml(targetPage, assets, store, vp.name);
            const path = `rebuild-pack/static/${slug}/${vp.name}.html`;
            await writeFileAtomic(join(options.outDir, path), html);
            staticByViewport[vp.name] = { path, warnings };
          }
          const styles = await sampleComputedStyles(targetPage);
          if (!needsSeparateContext) allStyleSamples.push(...styles);
          responsive.push({ slug, viewport: vp.name, styles, ...await captureResponsiveEvidence(targetPage) });

          layoutBoxesByViewport[vp.name] = await captureLayoutBoxes(targetPage);
          const semanticsPath = `${routeDir}/semantics-${vp.name}.yml`;
          await writeFileAtomic(join(options.outDir, semanticsPath), await captureSemantics(targetPage));
          semanticsByViewport[vp.name] = semanticsPath;

          // Stop rAF-driven canvas loops so full-page screenshots can rasterize.
          // Canvases keep their last painted frame.
          await targetPage.evaluate(() => {
            const w = window as unknown as { __mirrorRaf?: typeof requestAnimationFrame };
            if (!w.__mirrorRaf) {
              w.__mirrorRaf = window.requestAnimationFrame;
              window.requestAnimationFrame = (() => 0) as typeof requestAnimationFrame;
              window.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;
            }
          });

          const abovePath = `rebuild-pack/screenshots/${slug}_${vp.name}_above.png`;
          await targetPage.screenshot({
            path: join(options.outDir, abovePath),
            fullPage: false,
            animations: 'disabled',
            timeout: 120_000,
          });
          screenshots[`${vp.name}_above`] = abovePath;

          const fullPath = `rebuild-pack/screenshots/${slug}_${vp.name}_full.png`;
          await settleSelectedImages(targetPage);
          await targetPage.screenshot({
            path: join(options.outDir, fullPath),
            fullPage: true,
            animations: 'disabled',
            timeout: 120_000,
          });
          screenshots[`${vp.name}_full`] = fullPath;
          // Restore rAF so interaction handlers and their state screenshots behave normally.
          await targetPage.evaluate(() => {
            const w = window as unknown as { __mirrorRaf?: typeof requestAnimationFrame };
            if (w.__mirrorRaf) {
              window.requestAnimationFrame = w.__mirrorRaf;
              w.__mirrorRaf = undefined;
            }
          });
          const interactionsPath = needsSeparateContext ? `${routeDir}/interactions-${vp.name}.json` : `${routeDir}/interactions.json`;
          const stateSemantics: string[] = [];
          const controls = restricted || await blocked(targetPage, routeUrl, slug, vp.name) ? [] : await performSafeInteractions(targetPage, maxSafeClicks,
            () => recordedUrlsOrder.length, idx => Array.from(new Set(recordedUrlsOrder.slice(idx))), undefined,
            async index => {
              await collectRoutes(targetPage);
              const path = `${routeDir}/states/${vp.name}-${index}.png`;
              const treePath = `${routeDir}/states/${vp.name}-${index}.yml`;
              await writeFileAtomic(join(options.outDir, treePath), await captureSemantics(targetPage));
              stateSemantics.push(treePath);
              await targetPage.evaluate(() => {
                const w = window as unknown as { __mirrorRaf?: typeof requestAnimationFrame };
                if (!w.__mirrorRaf) {
                  w.__mirrorRaf = window.requestAnimationFrame;
                  window.requestAnimationFrame = (() => 0) as typeof requestAnimationFrame;
                  window.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;
                }
              });
              await targetPage.screenshot({ path: join(options.outDir, path), animations: 'disabled', fullPage: true, timeout: 120_000 });
              await targetPage.evaluate(() => {
                const w = window as unknown as { __mirrorRaf?: typeof requestAnimationFrame };
                if (w.__mirrorRaf) {
                  window.requestAnimationFrame = w.__mirrorRaf;
                  w.__mirrorRaf = undefined;
                }
              });
              return path;
            }, options.exploreInteractions);
          await drain();
          await writeJsonAtomic(join(options.outDir, interactionsPath), controls.map((c, i) => ({
            ...c, viewport: vp.name, semantics: stateSemantics[i], beforeScreenshot: i ? controls[i - 1]!.screenshot : fullPath,
          })));
          interactionsByViewport[vp.name] = interactionsPath;
        } finally {
          if (needsSeparateContext) {
            await drain();
            await targetCtx.close();
          }
        }
      }

      const layoutBoxesPath = `rebuild-pack/routes/${slug}/layout-boxes.json`;
      await writeJsonAtomic(join(options.outDir, layoutBoxesPath), layoutBoxesByViewport);

      routes.push({
        slug,
        url: routeUrl,
        documentAssetId: docAsset?.id ?? null,
        hydrationKind: detectHydrationKind(rawHtml),
        screenshots,
        rawHtmlPath,
        postJsDomPath,
        rebuildPack: {
          semanticDom: `rebuild-pack/routes/${slug}/dom-semantic.html`,
          a11yTree: a11yPath,
          layoutBoxes: layoutBoxesPath,
          interactions: interactionsByViewport[viewports[0]!.name]!,
          interactionsByViewport,
          semanticsByViewport,
          panelsByViewport,
          ...(options.exploreInteractions && { scrollByViewport }),
          embeddedByViewport,
          ...(Object.keys(motionByViewport).length && { motionByViewport }),
          ...(Object.keys(presentationByViewport).length && { presentationByViewport }),
          ...(Object.keys(staticByViewport).length && { staticByViewport }),
          postJsDomByViewport,
        },
      });
      if (accessBlocks.length) break;
    }

    await drain();
    await writeJsonAtomic(join(options.outDir, '_tools', 'computed-styles.json'), allStyleSamples);
    await writeJsonAtomic(join(options.outDir, '_tools', 'responsive.json'), responsive);
    await context.close();
    await drain();

    if (options.runStaticDiscovery !== false && !accessBlocks.length) {
      const fetcher = new ResumableFetcher({
        rootDir: options.outDir,
        store,
        allowLocal,
        maxConcurrency: 4,
        maxRequestsPerSecond: allowLocal ? 50 : 5,
      });
      await fetcher.loadState();
      const disc = await discoverAndFetch({
        store,
        fetcher,
        targetOrigin,
        existingAssets: assets,
        maxTotalAssets: options.maxTotalAssets,
        includeExternalAssets: options.includeExternalAssets ?? false,
        assetOrigins: options.assetOrigins,
      });
      rejectedSpaFallbacks += disc.rejectedSpaFallbacks;
      lockedSkipped += disc.lockedSkipped;
      errors += disc.errors;

      for (const rec of disc.addedAssets) {
        assets.push(rec);
      }
      for (let i = 0; i < assets.length; i++) {
        const a = assets[i]!;
        const smId = disc.updatedSourceMapLinks[a.id];
        if (smId) {
          assets[i] = { ...a, sourceMapAssetId: smId };
        }
      }
    }

    const stored = await checkStoredAssets(store, assets);
    const failed = new Set(stored.failedAssetIds);
    const recoveredImageRequests = [];
    for (const { viewport, counts, headers } of cancellations) {
      for (const [url, count] of counts) {
        const accepts = headers.get(url) ?? [];
        const assetId = accepts.length === count ? recoveredImage(assets, viewport, url, accepts, failed) : undefined;
        for (let i = 0; i < count; i++) {
          const request = { url, viewport, reason: 'net::ERR_ABORTED' };
          if (assetId) recoveredImageRequests.push({ ...request, assetId });
          else {
            runtimeFailures.push(request);
            errors++;
          }
        }
      }
    }
    const independentChecks = options.verifyStaticHashes && !accessBlocks.length
      ? await seedFetcher.verifyDoubleFetch(assets.filter(a => ['script', 'stylesheet', 'image', 'font', 'wasm'].includes(a.resourceType)))
      : { checked: 0, matched: 0, mismatchedUrls: [] };
    const manifest: Manifest = {
      schemaVersion: '1.0.0',
      capturedAt: new Date().toISOString(),
      targetOrigin,
      rights: {
        mode: options.rightsMode ?? 'study',
        ownerTokenVerified: false,
        robotsTxtChecked,
        notes: options.rightsNotes ?? (options.rightsMode ? 'User-declared rights; unverified.' : 'No rights declared.'),
      },
      captureEngine: {
        primary: 'playwright-chromium',
        primaryVersion,
        sidecar: null,
        fallbackReasons: ['ground-truth-visual-tokens', 'full-blink-platform-support'],
      },
      viewports,
      maxScrollSteps,
      coverage: { routeLimitReached, incompleteScrolls, ...(incompletePanels.length && { incompletePanels }),
        accessBlocks,
        ...(incompleteEmbedded.length && { incompleteEmbedded }) },
      routes,
      assets: assets.map(a => ({ ...a, hashVerified: !failed.has(a.id) })),
      // Later profiles can add observations to an already recorded asset.
      apiMocks: apiMocks.map(({ mock, assetIndex }) => ({ ...mock, observedIn: assets[assetIndex]!.observedIn })),
      integritySummary: {
        totalAssets: assets.length,
        ...stored,
        runtimeFailures,
        ...(recoveredImageRequests.length && { recoveredImageRequests }),
        independentChecks,
        rejectedSpaFallbacks,
        lockedSkipped,
        errors,
      },
    };

    await writeJsonAtomic(join(options.outDir, 'manifest.json'), manifest);
    return manifest;
  } finally {
    await browser.close();
  }
}
