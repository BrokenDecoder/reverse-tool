import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { chromium, type Browser } from 'playwright';
import { BlobStore, checkStoredAssets } from './blob-store.ts';
import { accessSummary, captureFailures, replayFailures } from './diagnostics.ts';
import { captureLayoutBoxes, performSafeInteractions } from './capture.ts';
import { performSafeScrollSweep, sweepPanels, type PanelEvidence } from './scroll.ts';
import { captureEmbedded, compareEmbedded, type EmbeddedEvidence } from './embedded.ts';
import { captureSemantics, profileContext } from './profiles.ts';
import { navigateAndSettle, settleSelectedImages } from './navigation.ts';
import type { ImageMetrics, InteractionRecord, LayoutBoxRecord, Manifest, ReloadResult, RouteCaptureArtifacts, VerificationReport, VerificationViewportResult, ViewportSpec } from './types.ts';
import { writeFileAtomic, writeJsonAtomic } from './utils.ts';
import { compareLayoutBoxes, comparePngBuffers } from './visual.ts';
export { comparePngBuffers } from './visual.ts';

export interface VerifyOptions {
  readonly rootDir: string;
  readonly reportDir?: string;
  readonly candidateOrigin: string;
  readonly reloads?: number;
  readonly maxBoxShiftPx?: number;
  readonly maxMismatchRatio?: number;
  readonly minSsim?: number;
  readonly maxPatchMismatch?: number;
  readonly verifyInteractions?: boolean;
}

function settings(options: VerifyOptions): Required<VerifyOptions> {
  const { maxPatchMismatch = 0.30 } = options;
  const { reloads = 3, maxBoxShiftPx = 8, maxMismatchRatio = 0.05, minSsim = 0.95 } = options;
  if (!Number.isSafeInteger(reloads) || reloads < 1) throw new RangeError('reloads must be a positive integer');
  if (!Number.isFinite(maxBoxShiftPx) || maxBoxShiftPx < 0) throw new RangeError('Invalid maxBoxShiftPx');
  for (const [key, n] of Object.entries({ minSsim, maxMismatchRatio, maxPatchMismatch })) {
    if (!Number.isFinite(n) || n < 0 || n > 1) throw new RangeError(`Invalid ${key}`);
  }
  const url = new URL(options.candidateOrigin);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Expected an HTTP(S) candidateOrigin');
  const verifyInteractions = options.verifyInteractions ?? false;
  if (verifyInteractions && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('Interaction verification requires a local candidate');
  }
  return { rootDir: options.rootDir, reportDir: options.reportDir ?? options.rootDir, candidateOrigin: url.origin, reloads, maxBoxShiftPx, maxMismatchRatio, minSsim, maxPatchMismatch, verifyInteractions };
}

function imageFailures(kind: string, metrics: ImageMetrics, config: Required<VerifyOptions>): string[] {
  const failures = [];
  if (!metrics.dimensionsMatch) failures.push(`${kind}: ${metrics.baselineSize} became ${metrics.candidateSize}`);
  if (metrics.mismatchRatio > config.maxMismatchRatio) failures.push(`${kind}: pixel mismatch ${metrics.mismatchRatio}`);
  if ((metrics.maxPatchMismatch ?? 0) > config.maxPatchMismatch) failures.push(`${kind}: local mismatch ${metrics.maxPatchMismatch}`);
  if (metrics.ssimScore < config.minSsim) failures.push(`${kind}: SSIM ${metrics.ssimScore}`);
  return failures;
}

function routePath(url: string): string {
  const { pathname, search, hash } = new URL(url);
  return pathname + search + hash;
}

function diffScore(metrics: ImageMetrics): number {
  return (metrics.dimensionsMatch ? 0 : 2) + Math.max(metrics.mismatchRatio, 1 - metrics.ssimScore, metrics.maxPatchMismatch ?? 0);
}

async function verifyViewport(
  browser: Browser, config: Required<VerifyOptions>, route: RouteCaptureArtifacts, vp: ViewportSpec,
  boxes: readonly LayoutBoxRecord[], scrollSteps: number,
  interactions: readonly InteractionRecord[],
): Promise<VerificationViewportResult> {
  const { candidateOrigin, rootDir, reportDir, reloads } = config;
  const target = candidateOrigin + routePath(route.url);
  const semanticsFile = route.rebuildPack.semanticsByViewport?.[vp.name];
  const semantics = semanticsFile ? await readFile(join(rootDir, semanticsFile), 'utf8') : undefined;
  const panelFile = route.rebuildPack.panelsByViewport?.[vp.name];
  const scroll = route.rebuildPack.scrollByViewport?.[vp.name];
  if (scroll !== undefined && (!Array.isArray(scroll) || scroll.length > scrollSteps ||
      scroll.some(frame => !Number.isFinite(frame?.top) || typeof frame.screenshot !== 'string'))) {
    throw new Error(`Invalid scroll baseline: ${route.slug}:${vp.name}`);
  }
  const embeddedFile = route.rebuildPack.embeddedByViewport?.[vp.name];
  const embedded: EmbeddedEvidence | undefined = embeddedFile ? JSON.parse(await readFile(join(rootDir, embeddedFile), 'utf8')) : undefined;
  const panels: PanelEvidence | undefined = panelFile ? JSON.parse(await readFile(join(rootDir, panelFile), 'utf8')) : undefined;
  if (panelFile && (!panels || !Array.isArray(panels.samples) || panels.samples.length > panels.budget)) {
    throw new Error(`Invalid panel baseline: ${route.slug}:${vp.name}`);
  }
  const kinds = ['above', 'full'] as const;
  const baselines = new Map<string, Buffer>();
  for (const kind of kinds) {
    const path = route.screenshots[`${vp.name}_${kind}`];
    if (!path) throw new Error(`Missing ${kind} baseline: ${route.slug}:${vp.name}`);
    baselines.set(kind, await readFile(join(rootDir, path)));
  }
  const blocked = new Set<string>();
  const consoleErrors: string[] = [];
  const shifted = new Set<string>();
  const attempts: ReloadResult[] = [];
  let horizontalOverflow = false;
  let maxBoxShiftPx = 0;
  let pixelMismatchRatio: number | null = null;
  let ssim: number | null = null;
  const recordMetrics = (metrics: ImageMetrics) => {
    pixelMismatchRatio = Math.max(pixelMismatchRatio ?? 0, metrics.mismatchRatio);
    ssim = Math.min(ssim ?? 1, metrics.ssimScore);
  };
  const diffPaths: VerificationViewportResult['diffPaths'] = {};
  const worst = { above: -1, full: -1 };
  let worstState: { score: number; path: string } | undefined;

  for (let load = 1; load <= reloads; load++) {
    const failures: string[] = [];
    let interactionsChecked = 0;
    const images: ReloadResult['images'] = {};
    const context = await browser.newContext(profileContext(vp));
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(new URL(candidateOrigin).hostname);
    if (local && /^[a-z0-9][a-z0-9_-]{0,47}$/i.test(vp.name)) {
      await context.setExtraHTTPHeaders({ 'x-mirror-profile': vp.name });
    }
    const interactionImages: NonNullable<ReloadResult['interactionImages']>[number][] = [];
    const panelImages: typeof interactionImages = [];
    const scrollImages: typeof interactionImages = [];
    const compareState = async (label: string, baseline: string, shot: Buffer, key: string) => {
      const { diffPng, ...metrics } = comparePngBuffers(await readFile(join(rootDir, baseline)), shot);
      const issues = imageFailures(label, metrics, config);
      failures.push(...issues);
      const diffPath = issues.length ? `_tools/diffs/${route.slug}_${vp.name}_load${load}_${key}.png` : undefined;
      if (diffPath) {
        await writeFileAtomic(join(reportDir, diffPath), diffPng);
        const score = diffScore(metrics);
        if (!worstState || score > worstState.score) worstState = { score, path: diffPath };
      }
      recordMetrics(metrics);
      return { baseline, metrics, diffPath };
    };
    const block = (url: string) => {
      blocked.add(url);
      failures.push(`Blocked ${url}`);
    };
    const error = (text: string) => {
      consoleErrors.push(text);
      failures.push(text);
    };
    try {
      const page = await context.newPage();
      let checkingInitialView = true;
      const documents = new Map<string, number>();
      await context.route('**/*', r => {
        const req = r.request();
        const url = req.url();
        if (/^(data|blob|about):/.test(url)) return r.continue();
        const parsed = new URL(url);
        if (parsed.origin !== candidateOrigin) {
          block(url);
          return r.abort('blockedbyclient');
        }
        // Bound scripted reloads before screenshots. Ignore subframes and recorded actions.
        if (checkingInitialView && req.isNavigationRequest() && req.frame() === page.mainFrame()) {
          const count = (documents.get(parsed.pathname) ?? 0) + 1;
          documents.set(parsed.pathname, count);
          if (count > 2 || documents.size > 6) {
            if (!failures.includes('Repeated navigation')) failures.push('Repeated navigation');
            return r.abort('aborted');
          }
        }
        return r.continue();
      });
      await context.routeWebSocket(/.*/, ws => {
        block(ws.url());
        return ws.close();
      });
      context.on('response', r => {
        if (r.status() >= 400) failures.push(`HTTP ${r.status()} ${r.url()}`);
      });
      context.on('requestfailed', req => failures.push(`${req.failure()?.errorText} ${req.url()}`));
      page.on('pageerror', err => error(err.message));
      page.on('console', msg => { if (msg.type() === 'error') error(msg.text()); });
      const { response, pendingCount } = await navigateAndSettle(page, target, 20_000);
      if (!response || response.headers()['x-mirror-spa-fallback'] === '1') failures.push('Missing captured document');
      if (failures.includes('Repeated navigation')) throw new Error('Repeated navigation');
      if (pendingCount) failures.push('Initial page requests did not settle');
      await page.evaluate(() => document.fonts.ready);
      if (scrollSteps > 0) {
        const sweep = await performSafeScrollSweep(page, scrollSteps, scroll && (async () => {
          const index = scrollImages.length;
          const frame = scroll[index];
          if (!frame) return;
          const top = await page.evaluate(() => window.scrollY);
          const label = `Scroll at ${frame.top}px`;
          if (Math.abs(top - frame.top) > config.maxBoxShiftPx) failures.push(`${label}: offset changed to ${top}px`);
          const image = await page.screenshot({ animations: 'disabled', timeout: 120_000 });
          scrollImages.push({ label, ...await compareState(label, frame.screenshot, image, `scroll${index}`) });
        }));
        if (sweep.timedOut) failures.push('Document scroll requests timed out');
        if (scroll && sweep.steps !== scroll.length) failures.push(`Scroll sample count changed: ${scroll.length} to ${sweep.steps}`);
      }
      if (panels && panels.budget !== 0) {
        let index = 0;
        const stats = await sweepPanels(page, panels.budget, async (sample, image) => {
          const i = index++;
          const expected = panels.samples[i];
          if (!expected) return;
          const offset = expected.axis === 'x' ? `x=${expected.left}` : expected.top;
          const label = `Panel ${expected.panel} at ${offset}px`;
          if (expected.panel !== sample.panel || Math.abs(expected.top - sample.top) > config.maxBoxShiftPx ||
              (expected.axis ?? 'y') !== sample.axis ||
              (expected.left !== undefined && Math.abs(expected.left - sample.left) > config.maxBoxShiftPx) ||
              (expected.width !== undefined && Math.abs(expected.width - sample.width) > config.maxBoxShiftPx) ||
              Math.abs(expected.height - sample.height) > config.maxBoxShiftPx) failures.push(`${label}: scroll geometry changed`);
          if (expected.text !== sample.text || expected.textTruncated !== sample.textTruncated) {
            failures.push(`${label}: text changed`);
            await writeJsonAtomic(join(reportDir, `_tools/diffs/${route.slug}_${vp.name}_load${load}_panel${i}.actual.json`), sample);
          }
          panelImages.push({ label, ...await compareState(label, expected.screenshot, image, `panel${i}`) });
        }, panels.version === 2);
        for (const panel of stats.timedOutPanels ?? []) failures.push(`Panel ${panel} screenshot timeout`);
        if (stats.panelCount !== panels.panelCount) failures.push(`Panel count changed: ${panels.panelCount} to ${stats.panelCount}`);
        if (index !== panels.samples.length) failures.push(`Panel sample count changed: ${panels.samples.length} to ${index}`);
        if (stats.unfinished > panels.unfinished) failures.push('Additional incomplete panel scrolls');
      }
      if (scrollSteps > 0 || panels?.budget) await page.waitForTimeout(150);
      if (failures.includes('Repeated navigation')) throw new Error('Repeated navigation');
      if (embedded) {
        const current = await captureEmbedded(page);
        const changes = compareEmbedded(embedded, current);
        if (changes.length) {
          failures.push(...changes);
          await writeJsonAtomic(join(reportDir, `_tools/diffs/${route.slug}_${vp.name}_load${load}_embedded.actual.json`), current);
        }
      }
      if (await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)) {
        horizontalOverflow = true;
        failures.push('Horizontal overflow');
      }
      const layout = compareLayoutBoxes(boxes, await captureLayoutBoxes(page), config.maxBoxShiftPx);
      maxBoxShiftPx = Math.max(maxBoxShiftPx, layout.maxShiftPx);
      for (const issue of layout.shifted) shifted.add(issue);
      failures.push(...layout.shifted);
      if (semantics !== undefined) {
        const observed = await captureSemantics(page);
        if (observed !== semantics) {
          const actual = observed.split('\n');
          const previous = semantics.split('\n');
          const line = previous.findIndex((text, i) => text !== actual[i]);
          failures.push(`Accessibility tree changed at line ${(line < 0 ? previous.length : line) + 1}`);
          await writeFileAtomic(join(reportDir, `_tools/diffs/${route.slug}_${vp.name}_${load}.actual.yml`), observed);
        }
      }
      // Stop rAF-driven canvas loops so full-page screenshots can rasterize.
      await page.evaluate(() => {
        const w = window as unknown as { __mirrorRaf?: typeof requestAnimationFrame };
        if (!w.__mirrorRaf) {
          w.__mirrorRaf = window.requestAnimationFrame;
          window.requestAnimationFrame = (() => 0) as typeof requestAnimationFrame;
          window.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;
        }
      });
      for (const kind of kinds) {
        if (kind === 'full') await settleSelectedImages(page);
        const shot = await page.screenshot({ fullPage: kind === 'full', animations: 'disabled', timeout: 120_000 });
        const { diffPng, ...metrics } = comparePngBuffers(baselines.get(kind)!, shot);
        images[kind] = metrics;
        failures.push(...imageFailures(kind, metrics, config));
        recordMetrics(metrics);
        const score = diffScore(metrics);
        if (score > worst[kind]) {
          const path = `_tools/diffs/${route.slug}_${vp.name}_${kind}.diff.png`;
          await writeFileAtomic(join(reportDir, path), diffPng);
          diffPaths[kind] = path;
          worst[kind] = score;
        }
      }
      checkingInitialView = false;
      await page.evaluate(() => {
        const w = window as unknown as { __mirrorRaf?: typeof requestAnimationFrame };
        if (w.__mirrorRaf) {
          window.requestAnimationFrame = w.__mirrorRaf;
          w.__mirrorRaf = undefined;
        }
      });
      if (interactions.length) {
        const observed = await performSafeInteractions(page, interactions.length, () => 0, () => [], interactions, async i => {
          const { screenshot: baseline, label, semantics: treePath } = interactions[i]!;
          if (treePath) {
            const tree = await captureSemantics(page);
            if (tree !== await readFile(join(rootDir, treePath), 'utf8')) {
              failures.push(`After ${label}: accessibility tree changed`);
              await writeFileAtomic(join(reportDir, `_tools/diffs/${route.slug}_${vp.name}_load${load}_state${i}.actual.yml`), tree);
            }
          }
          if (!baseline) return;
          await page.evaluate(() => {
            const w = window as unknown as { __mirrorRaf?: typeof requestAnimationFrame };
            if (!w.__mirrorRaf) {
              w.__mirrorRaf = window.requestAnimationFrame;
              window.requestAnimationFrame = (() => 0) as typeof requestAnimationFrame;
              window.cancelAnimationFrame = (() => {}) as typeof cancelAnimationFrame;
            }
          });
          const shot = await page.screenshot({ animations: 'disabled', fullPage: true, timeout: 120_000 });
          await page.evaluate(() => {
            const w = window as unknown as { __mirrorRaf?: typeof requestAnimationFrame };
            if (w.__mirrorRaf) {
              window.requestAnimationFrame = w.__mirrorRaf;
              w.__mirrorRaf = undefined;
            }
          });
          interactionImages.push({ label, ...await compareState(`After ${label}`, baseline, shot, `state${i}`) });
        });
        interactionsChecked = observed.length;
        for (const [i, expected] of interactions.entries()) {
          const actual = observed[i];
          if (!actual || !expected.stateDiff || !isDeepStrictEqual(expected.stateDiff, actual.stateDiff) ||
              routePath(expected.afterUrl) !== routePath(actual.afterUrl)) {
            failures.push(`Interaction mismatch: ${expected.label}`);
          }
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!failures.includes(message)) failures.push(message);
    } finally {
      await context.close();
    }
    attempts.push({ load, failures, images, interactionsChecked, interactionImages, panelImages, scrollImages });
  }
  const reloadsPassed = attempts.filter(a => !a.failures.length).length;
  const status = blocked.size || !reloadsPassed || reloadsPassed < reloads - 1 ? 'failed'
    : reloadsPassed === reloads ? 'passed' : 'flaky';
  return {
    viewport: `${route.slug}:${vp.name}`, reloadsPassed, reloadsTotal: reloads, attempts,
    externalRequestsBlocked: [...blocked], consoleErrors, horizontalOverflow, pixelMismatchRatio, ssim,
    maxBoxShiftPx, shiftedBoxes: [...shifted], diffPaths,
    diffImagePath: worstState && worstState.score > Math.max(worst.full, worst.above)
      ? worstState.path : diffPaths[worst.full > worst.above ? 'full' : 'above'] ?? null, status,
  };
}

export async function verifyMirrorOrRebuild(options: VerifyOptions): Promise<VerificationReport> {
  const config = settings(options);
  const { rootDir, candidateOrigin } = config;
  const manifest = JSON.parse(await readFile(join(rootDir, 'manifest.json'), 'utf8')) as Manifest;
  if (!manifest.routes?.length) throw new Error('No routes to verify');
  if (!manifest.viewports?.length) throw new Error('No viewports to verify');
  const { failedAssetIds } = await checkStoredAssets(new BlobStore(rootDir), manifest.assets);
  const captureIssues: string[] = [];
  const accessBlocks = manifest.coverage?.accessBlocks ?? [];
  const access = accessSummary(manifest);
  for (const block of accessBlocks) captureIssues.push(`${block.routeSlug}:${block.viewport}: ${block.reason}; comparison skipped`);
  const { runtimeFailures, independentChecks } = manifest.integritySummary;
  if (runtimeFailures?.length) captureIssues.push(`${runtimeFailures.length} runtime capture failure(s)`);
  if (independentChecks && independentChecks.checked !== independentChecks.matched) captureIssues.push('Independent hash checks failed');
  const results: VerificationViewportResult[] = [];
  const worst: VerificationReport['topWorstDiffs'][number][] = [];
  let browser: Browser | undefined;
  try {
    for (const route of manifest.routes) {
      const accessible = manifest.viewports.filter(vp => !accessBlocks.some(b => b.routeSlug === route.slug && b.viewport === vp.name));
      if (!accessible.length) continue;
      browser ??= await chromium.launch({ headless: true, args: ['--disable-gpu'] });
      const raw = await readFile(join(rootDir, route.rebuildPack.layoutBoxes), 'utf8');
      const layouts = JSON.parse(raw) as Record<string, LayoutBoxRecord[]>;
      for (const vp of accessible) {
        const path = route.rebuildPack.interactionsByViewport?.[vp.name] ?? (vp === manifest.viewports[0] ? route.rebuildPack.interactions : undefined);
        const interactions: InteractionRecord[] = config.verifyInteractions && path
          ? JSON.parse(await readFile(join(rootDir, path), 'utf8')) : [];
        if (!Array.isArray(interactions)) throw new Error('Invalid interaction baseline');
        const boxes = layouts[vp.name];
        if (!Array.isArray(boxes)) throw new Error(`Missing layout baseline: ${route.slug}:${vp.name}`);
        const result = await verifyViewport(browser, config, route, vp, boxes, manifest.maxScrollSteps ?? 12, interactions);
        results.push(result);
        const { pixelMismatchRatio, ssim, diffImagePath } = result;
        if (pixelMismatchRatio !== null && ssim !== null) {
          worst.push({ routeSlug: route.slug, viewport: vp.name, pixelMismatchRatio, ssim, diffImagePath });
        }
      }
    }
  } finally {
    await browser?.close();
  }
  const report: VerificationReport = {
    diagnostics: { access, profilesChecked: results.length, profilesBlocked: accessBlocks.length,
      captureFailures: captureFailures(manifest.integritySummary), replayFailures: replayFailures(results) },
    checkedAt: new Date().toISOString(), candidateOrigin, results, failedAssetIds, captureIssues, coverage: manifest.coverage,
    topWorstDiffs: worst.sort((a, b) => b.pixelMismatchRatio - a.pixelMismatchRatio || a.ssim - b.ssim).slice(0, 10),
    overallStatus: failedAssetIds.length || captureIssues.length || results.some(r => r.status === 'failed') ? 'failed'
      : results.some(r => r.status === 'flaky') ? 'flaky' : 'passed',
  };
  await writeJsonAtomic(join(config.reportDir, 'results.json'), report);
  return report;
}
