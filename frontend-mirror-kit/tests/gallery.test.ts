import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import { resolveSafeArtifactPath, startGalleryServer, type RunningGallery } from '../src/gallery-server.ts';
import type { Manifest } from '../src/types.ts';
import { writeFileAtomic, writeJsonAtomic } from '../src/utils.ts';

describe('dual-origin inspection gallery & diff viewer', () => {
  let rootDir = '';
  let running: RunningGallery;

  before(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'mirror-gallery-'));
    const manifest: Manifest = {
      schemaVersion: '1.0.0',
      capturedAt: new Date().toISOString(),
      targetOrigin: 'https://site.test',
      rights: { mode: 'owner', ownerTokenVerified: true, robotsTxtChecked: true, notes: 'test' },
      captureEngine: { primary: 'playwright-chromium', primaryVersion: 'test', sidecar: null, fallbackReasons: [] },
      viewports: [{ name: 'desktop', width: 1440, height: 900, deviceScaleFactor: 1 }],
      coverage: { routeLimitReached: true, incompleteScrolls: [{ routeSlug: 'home', viewport: 'desktop', steps: 2 }],
        incompleteEmbedded: [{ routeSlug: 'home', viewport: 'desktop', inaccessibleFrames: 2, omittedRoots: 0, truncated: 1 }],
        incompletePanels: [{ routeSlug: 'home', viewport: 'desktop', count: 1 }] },
      routes: [
        {
          slug: 'home',
          url: 'https://site.test/',
          documentAssetId: 'a1',
          hydrationKind: 'static-or-csr',
          screenshots: { desktop_above: 'rebuild-pack/screenshots/home_desktop_above.png', desktop_full: 'rebuild-pack/screenshots/home_desktop_full.png' },
          rawHtmlPath: 'raw/home.html',
          postJsDomPath: 'raw/home.postjs.html',
          rebuildPack: {
            semanticDom: 'rebuild-pack/routes/home/dom-semantic.html',
            a11yTree: 'rebuild-pack/routes/home/a11y-tree.json',
            layoutBoxes: 'rebuild-pack/routes/home/layout-boxes.json',
            interactions: 'rebuild-pack/routes/home/interactions.json',
          },
        },
      ],
      assets: [],
      apiMocks: [],
      integritySummary: { totalAssets: 2, hashChecked: 2, hashMatched: 2, rejectedSpaFallbacks: 1, lockedSkipped: 0, errors: 0 },
    };

    await writeJsonAtomic(join(rootDir, 'manifest.json'), manifest);
    for (const kind of ['above', 'full']) {
      const png = PNG.sync.write(new PNG({ width: 10, height: 10, fill: true }));
      await writeFileAtomic(join(rootDir, 'rebuild-pack', 'screenshots', `home_desktop_${kind}.png`), png);
      await writeFileAtomic(join(rootDir, '_tools', 'diffs', `${kind}.png`), png);
    }
    await writeJsonAtomic(join(rootDir, 'results.json'), {
      overallStatus: 'failed', results: [{ viewport: 'home:desktop', status: 'failed', pixelMismatchRatio: 0.2,
        maxBoxShiftPx: 0, ssim: 0.8, reloadsPassed: 0, reloadsTotal: 1, externalRequestsBlocked: [],
        attempts: [{ load: 1, failures: ['Missing footer'],
          scrollImages: [{ label: 'Scroll at 345px', baseline: 'rebuild-pack/screenshots/home_desktop_above.png', metrics: { mismatchRatio: 0 } }],
          panelImages: [{ label: 'Panel 1 at 120px',
          baseline: 'rebuild-pack/screenshots/home_desktop_above.png', metrics: { mismatchRatio: 0 } }], interactionImages: [{ label: 'Details',
          baseline: 'rebuild-pack/screenshots/home_desktop_full.png', diffPath: '_tools/diffs/full.png', metrics: { mismatchRatio: 0.27 } }] }],
        diffPaths: { above: '_tools/diffs/above.png', full: '_tools/diffs/full.png' } }],
    });
    await writeJsonAtomic(join(rootDir, 'rebuild-pack', 'design', 'tokens.json'), {
      colors: [{ hex: '#2563eb', rgba: 'rgba(37, 99, 235, 1)', count: 4, roles: ['background'] }],
      fontFamilies: [{ value: 'Inter', count: 3 }],
      fontSizes: [{ value: '16px', count: 2 }],
      borderRadii: [{ value: '6px', count: 1 }],
    });
    await writeJsonAtomic(join(rootDir, 'rebuild-pack', 'design', 'assets-map.json'), {
      images: [],
      fonts: [],
      svgs: [{ ref: 'svg-001', sha256: 'abc', path: 'rebuild-pack/design/svgs/svg-001.svg' }],
    });
    await writeFileAtomic(
      join(rootDir, 'rebuild-pack', 'design', 'svgs', 'svg-001.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><script>window.__xss=1</script><circle cx="5" cy="5" r="4"/></svg>',
    );
    await writeFileAtomic(join(rootDir, 'unbundled', 'sourcemap', 'abc', 'App.tsx'), 'export const App = () => null;\n');
    await writeFileAtomic(join(rootDir, 'unbundled', 'wakaru', 'a1', 'index.js'), 'export const unpacked = true;\n');
    await writeFileAtomic(join(rootDir, 'unbundled', 'clean', 'a2-app.js'), 'export const clean = true;\n');
    await writeJsonAtomic(join(rootDir, 'rebuild-pack', 'routes', 'home', 'interactions.json'), [
      {
        action: 'click',
        selector: '[role="tab"]',
        label: 'Details',
        beforeUrl: 'https://site.test/',
        afterUrl: 'https://site.test/',
        triggeredUrls: ['https://site.test/lazy.js'],
        stateDiff: { urlChanged: false, titleChanged: false, expandedDelta: 1, selectedDelta: 1, openDialogDelta: 0, addedText: ['Tab body'], removedText: [] },
      },
    ]);
    await writeJsonAtomic(join(rootDir, '_tools', 'secrets-scan.json'), { findingCount: 0, findings: [] });
    await writeFileAtomic(join(rootDir, 'blobs', '0'.repeat(64)), 'private-blob');

    running = await startGalleryServer({ rootDir, port: 0, runnerPort: 0 });
  });

  after(async () => {
    await running.close();
    await rm(rootDir, { recursive: true, force: true });
  });

  it('refuses equal gallery and isolated runner ports', async () => {
    await assert.rejects(
      () => startGalleryServer({ rootDir, port: 5999, runnerPort: 5999 }),
      /must differ/i,
    );
  });

  it('enforces dual-origin CSP and serves summary + code provenance index', async () => {
    assert.notEqual(running.gallery.port, running.runner.port);

    const htmlRes = await fetch(`${running.gallery.url}/`);
    assert.equal(htmlRes.status, 200);
    const csp = htmlRes.headers.get('content-security-policy') ?? '';
    assert.ok(csp.includes(`frame-src ${running.runner.url}`));

    const summary = (await (await fetch(`${running.gallery.url}/api/summary`)).json()) as {
      manifest: Manifest;
      interactionsBySlug: Record<string, unknown[]>;
    };
    assert.equal(summary.manifest.targetOrigin, 'https://site.test');
    assert.equal(summary.interactionsBySlug['home']?.length, 1);

    const codeIndex = (await (await fetch(`${running.gallery.url}/api/code-index`)).json()) as {
      files: { path: string; tier: string }[];
    };
    assert.deepEqual(
      codeIndex.files.map((f) => f.tier),
      ['exact source', 'wakaru', 'clean'],
    );
  });

  it('sandboxes artifact responses and blocks traversal or unapproved roots', async () => {
    const svgRes = await fetch(`${running.gallery.url}/api/file?path=rebuild-pack/design/svgs/svg-001.svg`);
    assert.equal(svgRes.status, 200);
    assert.equal(svgRes.headers.get('content-security-policy'), "sandbox; default-src 'none'");
    assert.equal(svgRes.headers.get('x-content-type-options'), 'nosniff');

    const traversal = await fetch(`${running.gallery.url}/api/file?path=rebuild-pack/../../manifest.json`);
    assert.equal(traversal.status, 403);

    const blobsDenied = await fetch(`${running.gallery.url}/api/file?path=blobs/${'0'.repeat(64)}`);
    assert.equal(blobsDenied.status, 403);

    assert.equal(await resolveSafeArtifactPath(rootDir, 'C:\\Windows\\win.ini'), null);
    assert.equal(await resolveSafeArtifactPath(rootDir, 'rebuild-pack/\0evil.svg'), null);
  });

  it('renders tabs, swatches, sandboxed SVGs, code viewer, and separate-origin iframe in Chromium without errors', async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('console', (m) => {
        if (m.type() === 'error') errors.push(m.text());
      });

      await page.goto(running.gallery.url, { waitUntil: 'networkidle' });
      assert.ok((await page.textContent('#app'))?.includes('https://site.test'));
      assert.match(await page.innerText('#app'), /Route limit reached/);
      assert.match(await page.innerText('#app'), /home:desktop \(2 steps\)/);
      assert.match(await page.innerText('#app'), /Incomplete panel scrolls: home:desktop \(1\)/);
      assert.match(await page.innerText('#app'), /2 inaccessible frames, 0 omitted roots, 1 truncated/);

      await page.click('button[data-tab="compare"]');
      assert.equal(await page.locator('.compare-pair img').count(), 8);
      assert.match(await page.innerText('#app'), /Panel 1 at 120px/);
      assert.match(await page.innerText('#app'), /Scroll at 345px/);
      await page.getByText('After Details', { exact: false }).click();
      assert.equal(await page.locator('details[open] img').count(), 2);
      assert.match(await page.innerText('#app'), /Missing footer/);
      assert.match(await page.innerText('#app'), /Mismatch: 20\.000%/);

      await page.click('button[data-tab="tokens"]');
      assert.ok((await page.textContent('#app'))?.includes('#2563eb'));
      assert.equal(await page.locator('.svg-card img').count(), 1);
      assert.equal(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss ?? 0), 0);

      await page.click('button[data-tab="code"]');
      await page.locator('.file-btn').first().click();
      await page.waitForTimeout(150);
      assert.ok((await page.textContent('pre'))?.includes('export const App'));

      await page.click('button[data-tab="preview"]');
      const iframeSrc = await page.locator('iframe.runner').getAttribute('src');
      assert.equal(iframeSrc, running.runner.url);
      assert.notEqual(new URL(iframeSrc!).origin, new URL(running.gallery.url).origin);

      await page.route('**/api/summary', async route => {
        const summary = await (await route.fetch()).json();
        summary.results.diagnostics = {
          access: { eligible: 1, total: 1 }, profilesChecked: 1, profilesBlocked: 0,
          captureFailures: [], replayFailures: [{ reason: 'Repeated navigation', count: 1, examples: [] }],
        };
        Object.assign(summary.results.results[0], {
          pixelMismatchRatio: null, ssim: null, diffPaths: {},
          attempts: [{ load: 1, failures: ['Repeated navigation'], images: {} }],
        });
        await route.fulfill({ json: summary });
      });
      await page.goto(`${running.gallery.url}/?case=no-images`);
      await page.getByText('Eligible for comparison: 1 of 1 captured views.').waitFor();
      assert.match(await page.innerText('#app'), /Replay: Repeated navigation \(1\)/);
      await page.click('button[data-tab="compare"]');
      assert.match(await page.innerText('#app'), /No images compared/);
      assert.doesNotMatch(await page.innerText('#app'), /Mismatch:|SSIM:/);
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  });
});
