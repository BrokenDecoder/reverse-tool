import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { captureSite } from '../src/capture.ts';
import { reconstruct } from '../src/reconstruct.ts';
import { validTargets } from '../src/reconstruct-repair.ts';
import { writeFileAtomic } from '../src/utils.ts';

// data-spacing is intentionally outside the React export's attribute allowlist.
// The repair may restore observed presentation, but invents no missing content.
const CSS = `body{margin:0;font:16px Arial}main{height:auto;color:#111;background:#eee;padding:12px}
body[data-spacing=custom] main{padding:36px;color:#fff;background:#164b82}
body[data-spacing=custom] aside{height:200px;background:tomato}`;

const viewports = [
  { name: 'desktop', width: 600, height: 420, deviceScaleFactor: 1 },
  { name: 'phone', width: 360, height: 400, deviceScaleFactor: 1, isMobile: true, hasTouch: true },
];

async function fixture(rootDir: string, variant: string) {
  const server = createServer((req, res) => {
    if (req.url !== '/') { res.writeHead(404).end(); return; }
    res.writeHead(200, {'Content-Type': 'text/html'}).end(`<!doctype html><meta name="viewport" content="width=device-width">
      <style>${CSS}</style><body ${variant === 'clean' ? '' : 'data-spacing="custom"'}>
      <main id="catalog"><h1>Stock check</h1><details><summary>Dispatch</summary>Ships Tuesday</details></main>
      ${variant === 'reject' ? '<aside>More information</aside>' : ''}</body>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No fixture address');
  try {
    return await captureSite({ url: `http://127.0.0.1:${address.port}/`, outDir: rootDir, rightsMode: 'owner', allowLocal: true,
      viewports, maxRoutes: 1, maxScrollSteps: 0, maxSafeClicks: 1, runStaticDiscovery: false });
  } finally {
    const closed = once(server, 'close'); server.close(); server.closeAllConnections(); await closed;
  }
}

it('41: applies a verified repair and retains independent evidence for both profiles and the recorded action', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'repair-apply-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const rootDir = join(dir, 'capture'), outDir = join(dir, 'app');
  await fixture(rootDir, 'repair');
  const result = await reconstruct({ rootDir, outDir, verify: true, repair: true, reloads: 1 });
  const baseline = JSON.parse(await readFile(join(outDir, 'verification/baseline/results.json'), 'utf8'));
  assert.equal(baseline.overallStatus, 'failed');
  assert.deepEqual(result.repair, { status: 'applied', affectedViews: ['home:desktop', 'home:phone'] });
  assert.equal(result.report!.overallStatus, 'passed');
  for (const view of result.report!.results) {
    assert.equal(view.pixelMismatchRatio, 0);
    assert.equal(view.attempts[0]!.interactionsChecked, 1);
    assert.deepEqual(view.externalRequestsBlocked, []);
  }
  assert.match(await readFile(join(outDir, 'src/styles/page1.css'), 'utf8'), /main#catalog/);
});

it('42: rejects a proposal that leaves other differences and restores both copies of the stylesheet', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'repair-reject-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const rootDir = join(dir, 'capture'), outDir = join(dir, 'app');
  await fixture(rootDir, 'reject');
  const result = await reconstruct({ rootDir, outDir, verify: true, repair: true, reloads: 1 });
  assert.equal(result.repair?.status, 'rejected');
  assert.equal(result.report?.overallStatus, 'failed');
  for (const variant of result.variants) {
    const original = await readFile(join(outDir, 'src', variant.css), 'utf8');
    assert.doesNotMatch(original, /Styles restored from verified capture evidence/);
    assert.equal(await readFile(join(outDir, 'dist', variant.css), 'utf8'), original);
  }
});

it('43: keeps a passing project unchanged', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'repair-clean-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const rootDir = join(dir, 'capture'), outDir = join(dir, 'app');
  await fixture(rootDir, 'clean');
  const result = await reconstruct({ rootDir, outDir, verify: true, repair: true, reloads: 1 });
  assert.equal(result.repair?.status, 'unneeded');
  assert.equal(result.report?.overallStatus, 'passed');
});

it('44: reports missing evidence on older captures and retains the original result', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'repair-legacy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const rootDir = join(dir, 'capture'), outDir = join(dir, 'app');
  const m = await fixture(rootDir, 'repair');
  const routes = m.routes.map(({ rebuildPack, ...r }) => {
    const { presentationByViewport: _presentation, ...remaining } = rebuildPack;
    return { ...r, rebuildPack: remaining };
  });
  await writeFileAtomic(join(rootDir, 'manifest.json'), JSON.stringify({ ...m, routes }));
  const result = await reconstruct({ rootDir, outDir, verify: true, repair: true, reloads: 1 });
  assert.equal(result.repair?.status, 'unavailable');
  assert.equal(result.report?.overallStatus, 'failed');
});

it('45: requires explicit verification before repair and limits imported style values', async () => {
  await assert.rejects(reconstruct({ rootDir: '', outDir: '', repair: true }), /requires verification/);
  const safe = { tag: 'section', id: 'card', background: 'rgb(12, 20, 33)', color: 'rgb(0, 0, 0)', padding: ['1px','2px','1px','2px'] };
  assert.deepEqual(validTargets([safe, { ...safe, tag: 'script' }, { ...safe, id: 'card extra' },
    { ...safe, background: 'url(https://fixtures.invalid/)' }, { ...safe, padding: ['1px; color: red', '2px', '1px', '2px'] }]), [safe]);
});
