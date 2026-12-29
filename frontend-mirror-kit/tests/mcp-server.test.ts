import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { resolveWorkspacePath } from '../src/mcp-server.ts';

it('confines MCP paths to the configured workspace and refuses existing destinations', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mirror-mcp-path-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'captures'));
  assert.equal(await resolveWorkspacePath(root, 'captures/site', 'create'), join(root, 'captures', 'site'));
  await assert.rejects(resolveWorkspacePath(root, '../outside', 'create'), /outside MIRROR_MCP_WORKSPACE/);
  await assert.rejects(resolveWorkspacePath(root, 'missing/site', 'create'), error => (
    (error as NodeJS.ErrnoException).code === 'ENOENT'
  ));
  await assert.rejects(resolveWorkspacePath(root, 'captures', 'create'), /refusing to overwrite/);
});

it('serves evidence-oriented tools over MCP stdio and reads a capture manifest', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'mirror-mcp-protocol-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const captureDir = join(workspace, 'capture');
  await mkdir(captureDir);
  await writeFile(join(captureDir, 'manifest.json'), JSON.stringify({
    schemaVersion: '1.0.0', capturedAt: '2026-12-27T00:00:00.000Z', targetOrigin: 'https://example.test',
    rights: { mode: 'study', ownerTokenVerified: false, robotsTxtChecked: false, notes: 'test declaration' },
    captureEngine: { primary: 'playwright-chromium', primaryVersion: 'fixture', sidecar: null, fallbackReasons: [] },
    viewports: [{ name: 'desktop', width: 1280, height: 800, deviceScaleFactor: 1 }], routes: [], assets: [], apiMocks: [],
    integritySummary: { totalAssets: 0, hashChecked: 0, hashMatched: 0, rejectedSpaFallbacks: 0, lockedSkipped: 0, errors: 0 },
  }));

  const child = spawn(process.execPath, ['--import', 'tsx', 'src/mcp-server.ts'], {
    cwd: process.cwd(),
    env: { ...process.env, MIRROR_MCP_WORKSPACE: workspace },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => child.kill());
  const lines = createInterface({ input: child.stdout });
  const iterator = lines[Symbol.asyncIterator]();
  let requestId = 0;
  const request = async (method: string, params?: Record<string, unknown>) => {
    const id = ++requestId;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`);
    for (;;) {
      const next = await iterator.next();
      assert.equal(next.done, false, 'MCP server closed stdout before replying');
      const message = JSON.parse(next.value as string) as { id?: number; result?: unknown; error?: unknown };
      if (message.id !== id) continue;
      assert.equal(message.error, undefined, JSON.stringify(message.error));
      return message.result as Record<string, unknown>;
    }
  };

  const initialized = await request('initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'mirror-mcp-test', version: '1.0.0' },
  });
  assert.ok(initialized.serverInfo);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

  const listed = await request('tools/list');
  const tools = listed.tools as Array<{ name: string; description: string }>;
  assert.deepEqual(tools.map(tool => tool.name).sort(), [
    'mirror_build_rebuild_pack', 'mirror_capture_site', 'mirror_inspect_capture', 'mirror_reconstruct_app', 'mirror_verify_capture',
  ]);
  assert.ok(tools.every(tool => tool.description.length > 0));

  const called = await request('tools/call', { name: 'mirror_inspect_capture', arguments: { captureDir: 'capture' } });
  const structured = called.structuredContent as { evidenceType: string; assetCount: number; rightsDeclaration: { mode: string } };
  assert.equal(structured.evidenceType, 'capture_manifest');
  assert.equal(structured.assetCount, 0);
  assert.equal(structured.rightsDeclaration.mode, 'study');
  lines.close();
  child.kill();
});
