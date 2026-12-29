import { join, resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { BlobStore, checkStoredAssets } from './blob-store.ts';
import { captureSite } from './capture.ts';
import { accessSummary, captureFailures } from './diagnostics.ts';
import { discoverAndFetch } from './discover.ts';
import { ResumableFetcher } from './fetcher.ts';
import { startGalleryServer } from './gallery-server.ts';
import { buildRebuildPack } from './pack.ts';
import { validateProfiles } from './profiles.ts';
import { startIsolatedRunnerServer, startReplayServer } from './replay-server.ts';
import type { Manifest, RightsMode } from './types.ts';
import { appendTrialLog, writeJsonAtomic } from './utils.ts';
import { verifyMirrorOrRebuild } from './verify.ts';

interface ParsedArgs {
  readonly command: string;
  readonly positional: readonly string[];
  readonly flags: Readonly<Record<string, string | boolean>>;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const command = argv[0] ?? 'help';
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i]!;
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(token);
    }
  }
  return { command, positional, flags };
}

function printHelp(): void {
  console.log(`frontend-mirror-kit CLI

Commands:
  capture, run and discover: [--asset-origins https://cdn.example.org,https://img.example.org] (instead of --include-external)
  capture and run: [--no-discovery] (skip static discovery)
  capture and run: [--max-assets 500] (static discovery budget including runtime records)
  capture and run: [--max-panel-steps 0..48] (default: smaller of 12 and --max-scroll-steps)
  capture and run: [--static-export] (editable HTML for owner or licensed captures)
  capture and run: [--explore-interactions] (hover, tap, menus and carousels; --max-clicks limits all actions)
  capture <url> --out <dir> [--profiles file.json] [--rights owner|licensed|study] [--max-routes 5] [--max-scroll-steps 12] [--max-clicks 8] [--allow-local] [--include-external] [--verify-static-hashes]
  discover --dir <dir> [--allow-local] [--max-rounds 4] [--max-assets 500] [--include-external]
  replay --dir <dir> [--profile name] [--port 4173] [--runner-port 4174] (defaults to the first captured profile)
  gallery --dir <dir> [--port 5173] [--runner-port 4174] [--replay-origin http://127.0.0.1:4173]
  pack --dir <dir>
  reconstruct --dir <capture> --out <new-project> [--mocks] [--verify [--repair]] [--reloads 3]
  verify --dir <dir> [--origin http://127.0.0.1:4173] [--reloads 3] [--interactions]
  run <url> --out <dir> [--profiles file.json] [--rights owner|licensed|study] [--max-routes 5] [--max-scroll-steps 12] [--max-clicks 8] [--allow-local] [--include-external] [--verify-static-hashes] [--reloads 3]
`);
}

function numFlag(flags: Readonly<Record<string, string | boolean>>, key: string, fallback: number, min = 1): number {
  const val = flags[key];
  if (val === undefined) return fallback;
  const n = Number(val);
  if (typeof val !== 'string' || !val.trim() || !Number.isSafeInteger(n) || n < min) throw new Error(`--${key} requires an integer of at least ${min}`);
  return n;
}

function rightsFlag(val: string | boolean | undefined): RightsMode | undefined {
  if (val === undefined || val === 'owner' || val === 'licensed' || val === 'study') return val;
  throw new Error('--rights requires owner, licensed or study');
}

function enabled(val: string | boolean | undefined): boolean {
  if (val === undefined || val === 'false') return false;
  if (val === true || val === 'true') return true;
  throw new Error('Expected a boolean flag');
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const allowLocal = enabled(args.flags['allow-local']);
  const includeExternal = enabled(args.flags['include-external']);
  const origins = args.flags['asset-origins'];
  if (origins !== undefined && (typeof origins !== 'string' || !['capture','run','discover'].includes(args.command))) {
    throw new Error('--asset-origins requires a comma-separated list for capture, run or discover');
  }
  const assetOrigins = origins?.split(',').map(origin => origin.trim());
  const runStaticDiscovery = !enabled(args.flags['no-discovery']);
  const maxPanelSteps = args.flags['max-panel-steps'] === undefined ? undefined : numFlag(args.flags, 'max-panel-steps', 12, 0);
  const verifyStaticHashes = enabled(args.flags['verify-static-hashes']);
  const staticExport = enabled(args.flags['static-export']);
  const exploreInteractions = enabled(args.flags['explore-interactions']);
  if (exploreInteractions && !['capture', 'run'].includes(args.command)) throw new Error('--explore-interactions requires capture or run');
  if (staticExport && !['capture', 'run'].includes(args.command)) throw new Error('--static-export requires capture or run');
  const profiles = args.flags['profiles'];
  if (profiles !== undefined && (typeof profiles !== 'string' || !['capture', 'run'].includes(args.command))) {
    throw new Error('--profiles requires a JSON file for capture or run');
  }
  const viewports = typeof profiles === 'string' ? validateProfiles(JSON.parse(await readFile(profiles, 'utf8'))) : undefined;

  if (args.command === 'help' || args.command === '--help' || args.command === '-h') {
    printHelp();
    return;
  }

  if (args.command === 'reconstruct') {
    const { dir, out } = args.flags;
    if (typeof dir !== 'string' || !dir || typeof out !== 'string' || !out) {
      throw new Error('Usage: reconstruct --dir <capture> --out <new-project> [--mocks] [--verify [--repair]]');
    }
    const { reconstruct } = await import('./reconstruct.ts');
    const { report, ...summary } = await reconstruct({ rootDir: dir, outDir: out, mocks: enabled(args.flags['mocks']),
      verify: enabled(args.flags['verify']), repair: enabled(args.flags['repair']), reloads: numFlag(args.flags, 'reloads', 3) });
    console.log(JSON.stringify({ ...summary, build: 'passed', verifyStatus: report?.overallStatus,
      reportPath: report && join(summary.outDir, 'verification/results.json') }, null, 2));
    if (report && report.overallStatus !== 'passed') process.exitCode = 1;
    return;
  }

  if (args.command === 'capture') {
    const url = args.positional[0];
    const out = typeof args.flags['out'] === 'string' ? resolve(args.flags['out']) : '';
    if (!url || !out) {
      throw new Error('Usage: capture <url> --out <dir>');
    }
    const rightsMode = rightsFlag(args.flags['rights']);
    const manifest = await captureSite({
      url,
      viewports,
      outDir: out,
      rightsMode,
      verifyStaticHashes,
      staticExport,
      exploreInteractions,
      maxTotalAssets: numFlag(args.flags, 'max-assets', 500),
      maxPanelSteps,
      maxScrollSteps: numFlag(args.flags, 'max-scroll-steps', 12, 0),
      maxRoutes: numFlag(args.flags, 'max-routes', 5),
      maxSafeClicks: numFlag(args.flags, 'max-clicks', 8, 0),
      allowLocal,
      assetOrigins, runStaticDiscovery,
      includeExternalAssets: includeExternal,
    });
    const integrity = manifest.integritySummary;
    console.log(JSON.stringify({ outDir: out, routes: manifest.routes.length, assets: manifest.assets.length, apiMocks: manifest.apiMocks.length,
      staticFiles: staticExport ? manifest.routes.flatMap(r => Object.values(r.rebuildPack.staticByViewport ?? {})) : undefined,
      coverage: manifest.coverage, access: accessSummary(manifest), captureFailures: captureFailures(integrity), integrity }, null, 2));
    if (manifest.coverage?.accessBlocks?.length || integrity.failedAssetIds?.length || integrity.runtimeFailures?.length || integrity.independentChecks?.mismatchedUrls.length) process.exitCode = 1;
    return;
  }

  if (args.command === 'discover') {
    const dir = typeof args.flags['dir'] === 'string' ? resolve(args.flags['dir']) : '';
    if (!dir) throw new Error('Usage: discover --dir <dir>');
    const manifestPath = join(dir, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Manifest;
    if (manifest.coverage?.accessBlocks?.length) throw new Error('Discovery stopped: check coverage.accessBlocks');
    const store = new BlobStore(dir);
    const fetcher = new ResumableFetcher({
      rootDir: dir,
      store,
      allowLocal,
      maxConcurrency: 4,
      maxRequestsPerSecond: allowLocal ? 50 : 5,
    });
    await fetcher.loadState();
    const res = await discoverAndFetch({
      store,
      fetcher,
      targetOrigin: manifest.targetOrigin,
      existingAssets: manifest.assets,
      maxRounds: numFlag(args.flags, 'max-rounds', 4),
      assetOrigins,
      maxTotalAssets: numFlag(args.flags, 'max-assets', 500),
      includeExternalAssets: includeExternal,
    });
    const mergedAssets = [...manifest.assets, ...res.addedAssets].map(a => ({
      ...a, sourceMapAssetId: res.updatedSourceMapLinks[a.id] ?? a.sourceMapAssetId,
    }));
    const checks = await checkStoredAssets(store, mergedAssets);
    const failed = new Set(checks.failedAssetIds);
    if (failed.size) process.exitCode = 1;
    await writeJsonAtomic(manifestPath, {
      ...manifest,
      assets: mergedAssets.map(asset => ({ ...asset, hashVerified: !failed.has(asset.id) })),
      integritySummary: {
        ...manifest.integritySummary,
        ...checks,
        totalAssets: mergedAssets.length,
        rejectedSpaFallbacks: manifest.integritySummary.rejectedSpaFallbacks + res.rejectedSpaFallbacks,
        lockedSkipped: manifest.integritySummary.lockedSkipped + res.lockedSkipped,
        errors: manifest.integritySummary.errors + res.errors,
      },
    });
    console.log(JSON.stringify({ added: res.addedAssets.length, rounds: res.roundsRun, rejectedSpaFallbacks: res.rejectedSpaFallbacks, lockedSkipped: res.lockedSkipped }, null, 2));
    return;
  }

  if (args.command === 'replay') {
    const dir = typeof args.flags['dir'] === 'string' ? resolve(args.flags['dir']) : '';
    if (!dir) throw new Error('Usage: replay --dir <dir>');
    const port = numFlag(args.flags, 'port', 4173);
    const runnerPort = numFlag(args.flags, 'runner-port', 4174);
    const requested = args.flags['profile'];
    if (requested !== undefined && typeof requested !== 'string') throw new Error('Expected --profile <name>');
    // Ordinary browser navigations lack the verifier's X-Mirror-Profile header.
    const profile = requested ?? (JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')) as Manifest).viewports[0]?.name;
    const replay = await startReplayServer({ rootDir: dir, port, profile });
    const runner = await startIsolatedRunnerServer(runnerPort);
    console.log(`Replay proxy listening on ${replay.url}`);
    if (profile) console.log(`Default replay profile: ${JSON.stringify(profile)} (change with --profile)`);
    console.log(`Isolated preview runner listening on ${runner.url}`);
    const shutdown = async (): Promise<void> => {
      await Promise.allSettled([replay.close(), runner.close()]);
      process.exit(0);
    };
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
    return;
  }

  if (args.command === 'gallery') {
    const dir = typeof args.flags['dir'] === 'string' ? resolve(args.flags['dir']) : '';
    if (!dir) throw new Error('Usage: gallery --dir <dir>');
    const port = numFlag(args.flags, 'port', 5173);
    const runnerPort = numFlag(args.flags, 'runner-port', 4174);
    const replayOrigin = typeof args.flags['replay-origin'] === 'string' ? args.flags['replay-origin'] : null;
    const started = await startGalleryServer({ rootDir: dir, port, runnerPort, replayOrigin });
    console.log(`Dual-origin gallery listening on ${started.gallery.url}`);
    console.log(`Isolated preview runner listening on ${started.runner.url}`);
    const shutdown = async (): Promise<void> => {
      await started.close();
      process.exit(0);
    };
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
    return;
  }

  if (args.command === 'pack') {
    const dir = typeof args.flags['dir'] === 'string' ? resolve(args.flags['dir']) : '';
    if (!dir) throw new Error('Usage: pack --dir <dir>');
    const packed = await buildRebuildPack(dir);
    console.log(JSON.stringify({
      briefPath: packed.briefPath,
      deliveryIndexPath: packed.deliveryIndexPath,
      exactSourceCount: packed.exactSourceCount,
      wakaruModuleCount: packed.wakaruModuleCount,
      cleanModuleCount: packed.cleanModuleCount,
      vendorSkippedCount: packed.vendorSkippedCount,
      rejectedScriptCount: packed.rejectedScriptCount,
      svgCount: packed.svgCount,
      interactionDiffCount: packed.interactionDiffCount,
      secretFindings: packed.secretFindings.length,
    }, null, 2));
    return;
  }

  if (args.command === 'verify') {
    const dir = typeof args.flags['dir'] === 'string' ? resolve(args.flags['dir']) : '';
    if (!dir) throw new Error('Usage: verify --dir <dir>');
    const origin = typeof args.flags['origin'] === 'string' ? args.flags['origin'] : 'http://127.0.0.1:4173';
    const report = await verifyMirrorOrRebuild({
      rootDir: dir,
      candidateOrigin: origin,
      verifyInteractions: enabled(args.flags['interactions']),
      reloads: numFlag(args.flags, 'reloads', 3),
    });
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.overallStatus === 'passed' ? 0 : 1;
    return;
  }

  if (args.command === 'run') {
    const url = args.positional[0];
    const out = typeof args.flags['out'] === 'string' ? resolve(args.flags['out']) : '';
    if (!url || !out) throw new Error('Usage: run <url> --out <dir>');
    const rightsMode = rightsFlag(args.flags['rights']);
    const reloads = numFlag(args.flags, 'reloads', 3);
    const trialsPath = join(out, '_tools', 'trials.jsonl');

    const manifest = await captureSite({
      url,
      viewports,
      outDir: out,
      rightsMode,
      verifyStaticHashes,
      staticExport,
      exploreInteractions,
      maxTotalAssets: numFlag(args.flags, 'max-assets', 500),
      maxPanelSteps,
      maxScrollSteps: numFlag(args.flags, 'max-scroll-steps', 12, 0),
      maxRoutes: numFlag(args.flags, 'max-routes', 5),
      maxSafeClicks: numFlag(args.flags, 'max-clicks', 8, 0),
      allowLocal,
      assetOrigins, runStaticDiscovery,
      includeExternalAssets: includeExternal,
    });
    const packed = manifest.coverage?.accessBlocks?.length ? undefined : await buildRebuildPack(out);
    const replay = await startReplayServer({ rootDir: out, port: 0 });
    try {
      const report = await verifyMirrorOrRebuild({
        rootDir: out,
        candidateOrigin: replay.url,
        reloads,
        verifyInteractions: true,
      });
      await appendTrialLog(trialsPath, {
        ts: new Date().toISOString(),
        gate: 'T1',
        guess: `Captured ${manifest.assets.length} assets across ${manifest.routes.length} routes will replay offline cleanly`,
        test: `verifyMirrorOrRebuild(${replay.url})`,
        expected: 'overallStatus=passed, 0 external leaks',
        result: `overallStatus=${report.overallStatus}, results=${report.results.length}`,
        next: report.overallStatus === 'passed' ? 'Ready for AI rebuild from rebuild-pack/00-brief.md' : 'Inspect _tools/diffs/ and results.json',
      });
      console.log(JSON.stringify({
        outDir: out,
        assets: manifest.assets.length,
        routes: manifest.routes.length,
        coverage: manifest.coverage,
        apiMocks: manifest.apiMocks.length,
        deliveryIndexPath: packed?.deliveryIndexPath,
        staticFiles: staticExport ? manifest.routes.flatMap(r => Object.values(r.rebuildPack.staticByViewport ?? {})) : undefined,
        exactSourceCount: packed?.exactSourceCount,
        wakaruModuleCount: packed?.wakaruModuleCount,
        cleanModuleCount: packed?.cleanModuleCount,
        vendorSkippedCount: packed?.vendorSkippedCount,
        svgCount: packed?.svgCount,
        interactionDiffCount: packed?.interactionDiffCount,
        secretFindings: packed?.secretFindings.length,
        diagnostics: report.diagnostics,
        verifyStatus: report.overallStatus,
        captureIssues: report.captureIssues,
        failedAssetIds: report.failedAssetIds,
      }, null, 2));
      process.exitCode = report.overallStatus === 'passed' ? 0 : 1;
    } finally {
      await replay.close();
    }
    return;
  }

  throw new Error(`Unknown command: ${args.command}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
