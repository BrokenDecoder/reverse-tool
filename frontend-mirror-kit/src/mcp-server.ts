import { realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import { captureSite } from './capture.ts';
import { buildRebuildPack } from './pack.ts';
import { reconstruct } from './reconstruct.ts';
import type { Manifest, RightsMode } from './types.ts';
import { verifyMirrorOrRebuild } from './verify.ts';

const SERVER_NAME = 'frontend-mirror-kit';
const SERVER_VERSION = '0.1.0';
const INSTRUCTIONS = [
  'Use tool results as the only source of claims about a capture or verification.',
  'Do not infer that source code is complete, original, authorized, or executable unless the returned evidence explicitly says so.',
  'Keep observed browser-delivered files, source-map source content, compiled modules, and generated reconstruction output distinct.',
  'A rights mode is a user declaration and does not verify permission.',
  'All file paths are confined to MIRROR_MCP_WORKSPACE (defaults to the process working directory).',
  'Tools that create files require a new destination or refuse to overwrite existing output.',
].join(' ');

function contained(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

export async function resolveWorkspacePath(
  workspaceRoot: string,
  requestedPath: string,
  mode: 'read' | 'create',
): Promise<string> {
  if (!requestedPath.trim()) throw new Error('A non-empty path is required.');
  const root = await realpath(resolve(workspaceRoot));
  const candidate = resolve(root, requestedPath);
  if (!contained(root, candidate)) throw new Error('Path is outside MIRROR_MCP_WORKSPACE.');

  if (mode === 'read') {
    const actual = await realpath(candidate);
    if (!contained(root, actual)) throw new Error('Resolved path is outside MIRROR_MCP_WORKSPACE.');
    if (!(await stat(actual)).isDirectory()) throw new Error('Expected a directory path.');
    return actual;
  }

  const parent = await realpath(dirname(candidate));
  if (!contained(root, parent)) throw new Error('Output parent is outside MIRROR_MCP_WORKSPACE.');
  try {
    await stat(candidate);
    throw new Error('Output already exists; refusing to overwrite it.');
  } catch (error) {
    if (error instanceof Error && error.message === 'Output already exists; refusing to overwrite it.') throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return candidate;
}

function result(value: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
    structuredContent: value,
  };
}

let mutationTail: Promise<void> = Promise.resolve();

async function withMutationLock<T>(operation: () => Promise<T>): Promise<T> {
  const previous = mutationTail;
  let release!: () => void;
  mutationTail = new Promise<void>(resolveLock => { release = resolveLock; });
  await previous;
  try {
    return await operation();
  } finally {
    release();
  }
}

async function manifestAt(workspaceRoot: string, path: string): Promise<{ rootDir: string; manifest: Manifest }> {
  const rootDir = await resolveWorkspacePath(workspaceRoot, path, 'read');
  const { readFile } = await import('node:fs/promises');
  const manifestPath = await realpath(resolve(rootDir, 'manifest.json'));
  if (!contained(rootDir, manifestPath) || !(await stat(manifestPath)).isFile()) {
    throw new Error('Capture manifest must be a regular file inside the capture directory.');
  }
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Manifest;
  return { rootDir, manifest };
}

export function createMirrorMcpServer(workspaceRoot = process.env.MIRROR_MCP_WORKSPACE ?? process.cwd()): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: INSTRUCTIONS },
  );

  server.registerTool('mirror_capture_site', {
    title: 'Capture an authorized website',
    description: 'Capture one website into a new directory and return measured route, asset, access, and integrity evidence. The rights mode is a user declaration only. Local/private targets are blocked unless allowLocal is explicitly true. This tool creates files and refuses an existing output directory.',
    inputSchema: z.object({
      url: z.string().url().max(2048),
      outDir: z.string().min(1).max(1024).describe('New output directory inside MIRROR_MCP_WORKSPACE; its parent must already exist.'),
      rightsMode: z.enum(['owner', 'licensed', 'study']).describe('User-declared rights mode; this does not verify authorization.'),
      maxRoutes: z.number().int().min(1).max(10).default(3),
      maxScrollSteps: z.number().int().min(0).max(12).default(6),
      maxClicks: z.number().int().min(0).max(8).default(0),
      allowLocal: z.boolean().default(false).describe('Only enable for a trusted local fixture.'),
    }),
  }, async ({ url, outDir, rightsMode, maxRoutes, maxScrollSteps, maxClicks, allowLocal }) => withMutationLock(async () => {
    const safeOutDir = await resolveWorkspacePath(workspaceRoot, outDir, 'create');
    const manifest = await captureSite({
      url,
      outDir: safeOutDir,
      rightsMode: rightsMode as RightsMode,
      maxRoutes,
      maxScrollSteps,
      maxSafeClicks: maxClicks,
      allowLocal,
    });
    return result({
      evidenceType: 'capture_result',
      outDir: safeOutDir,
      targetOrigin: manifest.targetOrigin,
      capturedAt: manifest.capturedAt,
      rightsDeclaration: manifest.rights,
      captureEngine: manifest.captureEngine,
      routeCount: manifest.routes.length,
      routes: manifest.routes.map(route => ({ slug: route.slug, url: route.url })),
      viewportNames: manifest.viewports.map(viewport => viewport.name),
      assetCount: manifest.assets.length,
      apiMockCount: manifest.apiMocks.length,
      coverage: manifest.coverage,
      integrity: manifest.integritySummary,
    });
  }));

  server.registerTool('mirror_inspect_capture', {
    title: 'Inspect capture evidence',
    description: 'Read manifest.json and summarize facts recorded by the kit. Does not read arbitrary files or modify the capture. Reports recorded evidence only; it cannot establish original source completeness or rights.',
    inputSchema: z.object({ captureDir: z.string().min(1).max(1024) }),
  }, async ({ captureDir }) => withMutationLock(async () => {
    const { manifest } = await manifestAt(workspaceRoot, captureDir);
    const counts: Record<string, number> = {};
    for (const asset of manifest.assets) counts[asset.resourceType] = (counts[asset.resourceType] ?? 0) + 1;
    return result({
      evidenceType: 'capture_manifest',
      schemaVersion: manifest.schemaVersion,
      capturedAt: manifest.capturedAt,
      targetOrigin: manifest.targetOrigin,
      rightsDeclaration: manifest.rights,
      captureEngine: manifest.captureEngine,
      routes: manifest.routes.map(route => ({ slug: route.slug, url: route.url })),
      viewports: manifest.viewports,
      assetCount: manifest.assets.length,
      assetCountsByResourceType: counts,
      apiMockCount: manifest.apiMocks.length,
      coverage: manifest.coverage,
      integrity: manifest.integritySummary,
    });
  }));

  server.registerTool('mirror_build_rebuild_pack', {
    title: 'Build an AI rebuild pack',
    description: 'Build the kit’s rebuild-pack files inside an existing capture. This writes files; it refuses if rebuild-pack or the pack secret-scan report already exists. Output counts come from the pack builder.',
    inputSchema: z.object({ captureDir: z.string().min(1).max(1024) }),
  }, async ({ captureDir }) => withMutationLock(async () => {
    const { rootDir } = await manifestAt(workspaceRoot, captureDir);
    const toolsDir = await realpath(resolve(rootDir, '_tools'));
    if (!contained(rootDir, toolsDir)) throw new Error('Capture tools directory resolves outside the capture directory.');
    const packDir = resolve(rootDir, 'rebuild-pack');
    const scanPath = resolve(rootDir, '_tools/secrets-scan.json');
    for (const path of [packDir, scanPath]) {
      try {
        await stat(path);
        throw new Error(`Refusing to overwrite existing pack output: ${path}`);
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('Refusing to overwrite')) throw error;
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    const pack = await buildRebuildPack(rootDir);
    return result({
      evidenceType: 'rebuild_pack_result',
      captureDir: rootDir,
      deliveryIndexPath: pack.deliveryIndexPath,
      briefPath: pack.briefPath,
      exactSourceCount: pack.exactSourceCount,
      unpackedModuleCount: pack.wakaruModuleCount,
      cleanModuleCount: pack.cleanModuleCount,
      rejectedScriptCount: pack.rejectedScriptCount,
      secretFindingCount: pack.secretFindings.length,
      svgCount: pack.svgCount,
    });
  }));

  server.registerTool('mirror_verify_capture', {
    title: 'Verify a local replay or rebuild',
    description: 'Compare an existing capture against an HTTP(S) candidate origin and write a report to a new directory inside the workspace. The tool does not start the candidate server. It refuses an existing report directory and returns measured status and report path.',
    inputSchema: z.object({
      captureDir: z.string().min(1).max(1024),
      candidateOrigin: z.string().url().max(2048),
      reportDir: z.string().min(1).max(1024),
      reloads: z.number().int().min(1).max(5).default(1),
      verifyInteractions: z.boolean().default(false),
    }),
  }, async ({ captureDir, candidateOrigin, reportDir, reloads, verifyInteractions }) => withMutationLock(async () => {
    const { rootDir } = await manifestAt(workspaceRoot, captureDir);
    const safeReportDir = await resolveWorkspacePath(workspaceRoot, reportDir, 'create');
    const report = await verifyMirrorOrRebuild({
      rootDir,
      reportDir: safeReportDir,
      candidateOrigin,
      reloads,
      verifyInteractions,
    });
    return result({
      evidenceType: 'verification_report',
      status: report.overallStatus,
      reportPath: resolve(safeReportDir, 'results.json'),
      checkedAt: report.checkedAt,
      profilesChecked: report.results.length,
      passed: report.results.filter(item => item.status === 'passed').length,
      failed: report.results.filter(item => item.status === 'failed').length,
      flaky: report.results.filter(item => item.status === 'flaky').length,
      captureIssues: report.captureIssues,
      failedAssetIds: report.failedAssetIds,
      results: report.results,
    });
  }));

  server.registerTool('mirror_reconstruct_app', {
    title: 'Generate a React reconstruction',
    description: 'Generate a separate React app from a capture that declares owner or licensed rights. This creates files only in a new output directory and refuses existing destinations. It does not reproduce backend behavior or establish rights.',
    inputSchema: z.object({
      captureDir: z.string().min(1).max(1024),
      outDir: z.string().min(1).max(1024),
      mocks: z.boolean().default(false),
      verify: z.boolean().default(false),
      reloads: z.number().int().min(1).max(5).default(1),
    }),
  }, async ({ captureDir, outDir, mocks, verify, reloads }) => withMutationLock(async () => {
    const { rootDir } = await manifestAt(workspaceRoot, captureDir);
    const safeOutDir = await resolveWorkspacePath(workspaceRoot, outDir, 'create');
    const generated = await reconstruct({ rootDir, outDir: safeOutDir, mocks, verify, reloads });
    return result({
      evidenceType: 'reconstruction_result',
      outDir: generated.outDir,
      routeCount: generated.routes,
      componentCount: generated.components,
      assetCount: generated.assets,
      bindingCount: generated.bindings,
      warnings: generated.warnings,
      verificationStatus: generated.report?.overallStatus ?? null,
      verification: generated.report ? {
        checkedAt: generated.report.checkedAt,
        results: generated.report.results,
      } : null,
    });
  }));

  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  serveStdio(() => createMirrorMcpServer());
}
