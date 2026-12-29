import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { captureSite } from '../src/capture.ts';
import { startReplayServer } from '../src/replay-server.ts';
import { verifyMirrorOrRebuild } from '../src/verify.ts';

const sites = ['example.com/', 'www.wikipedia.org/', 'docs.python.org/3/', 'vite.dev/',
  'tailwindcss.com/', 'linear.app/', 'stripe.com/', 'threejs.org/'];
const viewports = [
  { name: 'desktop', width: 1024, height: 680, deviceScaleFactor: 1 },
  { name: 'mobile', width: 390, height: 760, deviceScaleFactor: 1, isMobile: true, hasTouch: true },
];

async function study(index: number, rootDir: string) {
  const m = await captureSite({ url: `https://${sites[index]}`, outDir: rootDir, viewports,
    rightsMode: 'study', maxRoutes: 1, maxSafeClicks: 0, maxScrollSteps: 1, maxPanelSteps: 0,
    runStaticDiscovery: false });
  const summary = { browser: m.captureEngine.primaryVersion, assets: m.assets.length,
    runtimeFailures: m.integritySummary.runtimeFailures?.length, coverage: m.coverage };
  await writeFile(join(rootDir, 'study.json'), JSON.stringify(summary));
  // Keep full-page PNG comparisons within a modest memory budget.
  for (const file of Object.values(m.routes[0]!.screenshots)) {
    const png = await readFile(join(rootDir, file));
    if (png.readUInt32BE(16) * png.readUInt32BE(20) > 12_000_000) throw new Error('Image budget');
  }
  const replay = await startReplayServer({ rootDir, port: 0 });
  try {
    const report = await verifyMirrorOrRebuild({ rootDir, candidateOrigin: replay.url, reloads: 1,
      minSsim: 0.98, maxMismatchRatio: 0.02, maxBoxShiftPx: 4 });
    const groups = report.diagnostics?.replayFailures.map(({ reason, count }) => ({ reason, count }));
    const views = report.results.map(r => ({ profile: r.viewport, status: r.status, mismatch: r.pixelMismatchRatio,
      ssim: r.ssim, shift: r.maxBoxShiftPx, external: r.externalRequestsBlocked.length }));
    await writeFile(join(rootDir, 'study.json'), JSON.stringify({ ...summary, status: report.overallStatus, groups, views }));
  } finally { await replay.close(); }
}

if (process.argv[2] === 'measure') {
  await study(Number(process.argv[3]), process.argv[4]!);
} else {
  const parent = process.argv[2];
  const rounds = process.argv.slice(3).map(Number);
  if (!parent || rounds.some(n => !Number.isInteger(n) || n < 1 || n > sites.length)) {
    throw new Error('Usage: node --import tsx bench/public.ts <scratch-directory> [round ...]');
  }
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(join(parent, 'public-'));
  console.log(root);
  const studies = [];
  for (const [index, site] of sites.entries()) {
    if (rounds.length && !rounds.includes(index + 1)) continue;
    const dir = join(root, String(index + 1));
    const start = Date.now();
    let error: string | undefined;
    try {
      await promisify(execFile)(process.execPath, ['--import', 'tsx', process.argv[1]!, 'measure', String(index), dir],
        { timeout: 150_000, maxBuffer: 1024 * 1024 });
    } catch (e) {
      const message = String(e);
      error = message.match(/Image budget|net::ERR_[A-Z_]+|Timeout \d+ms|ECONNRESET|ENOTFOUND/)?.[0] ??
        (e instanceof Error && 'killed' in e && e.killed ? 'Deadline' : 'Study error');
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'error.txt'), message);
    }
    const data = JSON.parse(await readFile(join(dir, 'study.json'), 'utf8').catch(() => '{}'));
    const entry = { round: index + 1, site, ms: Date.now() - start, ...data, error };
    console.log(JSON.stringify(entry));
    studies.push(entry);
    await writeFile(join(root, 'public.json'), JSON.stringify(studies, null, 2));
  }
}
