import { execFile } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';
import { TraceMap } from '@jridgewell/trace-mapping';
import { transform as esbuildTransform } from 'esbuild';
import { format as prettierFormat } from 'prettier';
import type { BlobStore } from './blob-store.ts';
import { sourceMapAnnotation } from './discover.ts';
import type { AssetRecord } from './types.ts';
import { sanitizeRelativePath, writeFileAtomic } from './utils.ts';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const MAX_FORMAT_BYTES = 1024 * 1024;
const MAX_VENDOR_CHECK_BYTES = 1.5 * 1024 * 1024;

const VENDOR_PATH_RE =
  /(?:^|[\/._-])(?:vendors?|chunk-vendors|framework|polyfills?|react-dom|lodash|three|jquery|bootstrap|monaco|echarts|chart\.js|d3|gsap|axios)(?:[\/._-]|$)/i;

const VENDOR_BANNER_RE =
  /@license\s+React\b|Copyright\s+(?:\(c\)\s*)?Meta Platforms|lodash\.com\/license|THREE\.REVISION|jQuery\s+v\d+/i;

const SCRIPT_EXT_RE = /\.(?:[cm]?js|jsx|ts|tsx)$/i;

export interface ExtractedSourceFile {
  readonly outputPath: string;
  readonly originalSource: string;
  readonly sourceTier: 'exact source' | 'compiled module';
  readonly parseOk: boolean;
  readonly mapAssetId?: string;
}

export interface CompiledProcessingResult {
  readonly cleanFiles: readonly ExtractedSourceFile[];
  readonly wakaruFiles: readonly ExtractedSourceFile[];
  readonly vendorSkippedFiles: readonly string[];
  readonly rejectedFiles: readonly string[];
  readonly optionalUnbundlerUsed: string | null;
}

export function isVendorBundle(urlStr: string, code: string, decodedBytes: number): boolean {
  if (decodedBytes > MAX_VENDOR_CHECK_BYTES) return true;
  try {
    const pathname = new URL(urlStr).pathname;
    if (VENDOR_PATH_RE.test(pathname)) return true;
  } catch {
    if (VENDOR_PATH_RE.test(urlStr)) return true;
  }
  if (decodedBytes > 64 * 1024 && VENDOR_BANNER_RE.test(code.slice(0, 8192))) {
    return true;
  }
  return false;
}

export async function verifyJsParses(code: string, loader: 'js' | 'jsx' | 'ts' | 'tsx' = 'js'): Promise<boolean> {
  try {
    await esbuildTransform(code, { loader, target: 'esnext' });
    return true;
  } catch {
    return false;
  }
}

function pickLoader(relPath: string): 'js' | 'jsx' | 'ts' | 'tsx' {
  const lower = relPath.toLowerCase();
  if (lower.endsWith('.tsx')) return 'tsx';
  if (lower.endsWith('.ts')) return 'ts';
  if (lower.endsWith('.jsx')) return 'jsx';
  return 'js';
}

function resolveWakaruEntry(): string | null {
  try {
    return require.resolve('wakaru/bin/wakaru');
  } catch {
    return null;
  }
}

async function listFilesRecursive(dir: string): Promise<string[]> {
  const out: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await listFilesRecursive(full)));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

export async function runWakaruUnpack(
  inputFilePath: string,
  outputDir: string,
  originalSource: string,
  rootDir: string,
): Promise<{
  files: ExtractedSourceFile[];
  rejected: string[];
}> {
  const wakaruEntry = resolveWakaruEntry();
  if (!wakaruEntry) {
    return { files: [], rejected: [] };
  }

  // Invoke Node directly on wakaru's JS shim (zero shell: true, avoids Windows .cmd EINVAL)
  await execFileAsync(
    process.execPath,
    [
      wakaruEntry,
      '--unpack=auto',
      '--provenance',
      '--formatter',
      '--force',
      '--json',
      '-o',
      outputDir,
      inputFilePath,
    ],
    {
      timeout: 30_000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    },
  );

  const emittedPaths = await listFilesRecursive(outputDir);
  const files: ExtractedSourceFile[] = [];
  const rejected: string[] = [];
  const { readFile } = await import('node:fs/promises');

  for (const absPath of emittedPaths) {
    if (!SCRIPT_EXT_RE.test(absPath) && !absPath.toLowerCase().endsWith('.vue')) continue;
    const relToRoot = relative(rootDir, absPath).replace(/\\/g, '/');
    if (SCRIPT_EXT_RE.test(absPath)) {
      const code = await readFile(absPath, 'utf8');
      const parseOk = await verifyJsParses(code, pickLoader(absPath));
      if (!parseOk) {
        rejected.push(relToRoot);
        continue;
      }
    }
    files.push({
      outputPath: relToRoot,
      originalSource,
      sourceTier: 'compiled module',
      parseOk: true,
    });
  }
  return { files, rejected };
}

export async function extractSourceMaps(
  rootDir: string,
  store: BlobStore,
  assets: readonly AssetRecord[],
): Promise<ExtractedSourceFile[]> {
  const extracted: ExtractedSourceFile[] = [];
  const linkedMaps = new Set(assets.map(a => a.sourceMapAssetId).filter(Boolean));
  const seenMaps = new Set<string>();
  for (const mapAsset of assets) {
    const externalMap = mapAsset.resourceType === 'sourcemap' || linkedMaps.has(mapAsset.id);
    if (!externalMap && (mapAsset.sourceMapAssetId || !['script', 'stylesheet'].includes(mapAsset.resourceType))) continue;
    if (seenMaps.has(mapAsset.sha256)) continue;
    let rawJson: string;
    try {
      rawJson = (await store.getByBlobPath(mapAsset.blobPath)).toString('utf8');
      if (!externalMap) {
        const ref = mapAsset.responseHeaders.sourcemap ?? mapAsset.responseHeaders['x-sourcemap'] ??
          sourceMapAnnotation(rawJson, mapAsset.resourceType === 'stylesheet');
        const data = ref?.match(/^data:application\/json(?:;charset=[^;,]+)?(;base64)?,(.+)$/i);
        if (!data) continue;
        const payload = decodeURIComponent(data[2]!);
        rawJson = data[1] ? Buffer.from(payload, 'base64').toString('utf8') : payload;
      }
    } catch {
      continue;
    }

    let trace: TraceMap;
    try {
      const parsed = JSON.parse(rawJson);
      if (parsed.version !== 3 || !Array.isArray(parsed.sources) || !Array.isArray(parsed.sourcesContent)) continue;
      trace = new TraceMap(parsed);
    } catch {
      continue;
    }

    seenMaps.add(mapAsset.sha256);
    const mapTag = mapAsset.sha256.slice(0, 10);
    for (const [index, source] of trace.sources.entries()) {
      if (!source || typeof source !== 'string') continue;
      const content = trace.sourcesContent?.[index];
      if (typeof content !== 'string') continue;

      const safeRel = sanitizeRelativePath(source);
      if (!safeRel) continue;

      const destRel = `unbundled/sourcemap/${mapTag}/${index}/${safeRel}`;
      const destAbs = join(rootDir, destRel);
      const isScript = SCRIPT_EXT_RE.test(safeRel);
      const parseOk = isScript ? await verifyJsParses(content, pickLoader(safeRel)) : true;
      await writeFileAtomic(destAbs, content);
      extracted.push({
        outputPath: destRel,
        originalSource: source,
        mapAssetId: mapAsset.id,
        sourceTier: 'exact source',
        parseOk,
      });
    }
  }
  return extracted;
}

export async function formatAndVerifyCompiledScripts(
  rootDir: string,
  store: BlobStore,
  assets: readonly AssetRecord[],
): Promise<CompiledProcessingResult> {
  const cleanFiles: ExtractedSourceFile[] = [];
  const wakaruFiles: ExtractedSourceFile[] = [];
  const vendorSkippedFiles: string[] = [];
  const rejectedFiles: string[] = [];
  const wakaruEntry = resolveWakaruEntry();
  let optionalUnbundlerUsed: string | null = wakaruEntry ? 'wakaru' : null;

  // A map can omit some or all source text. Keep a compiled representation too.
  const scripts = assets.filter((a) => a.resourceType === 'script');
  for (const script of scripts) {
    let raw: string;
    try {
      raw = (await store.getByBlobPath(script.blobPath)).toString('utf8');
    } catch {
      continue;
    }

    if (isVendorBundle(script.finalUrl, raw, script.decodedBytes)) {
      vendorSkippedFiles.push(script.finalUrl);
      continue;
    }

    if (script.decodedBytes > MAX_FORMAT_BYTES) {
      vendorSkippedFiles.push(script.finalUrl);
      continue;
    }

    const safeName =
      sanitizeRelativePath(new URL(script.finalUrl).pathname.replace(/^\/+/, '') || `${script.id}.js`) ??
      `${script.id}.js`;
    const baseName = safeName.split('/').pop() ?? `${script.id}.js`;

    // First attempt structural unpack + decompile with wakaru when installed
    if (wakaruEntry) {
      try {
        const inputPath = join(rootDir, script.blobPath);
        const outDir = join(rootDir, 'unbundled', 'wakaru', script.id);
        const unpacked = await runWakaruUnpack(inputPath, outDir, script.finalUrl, rootDir);
        wakaruFiles.push(...unpacked.files);
        rejectedFiles.push(...unpacked.rejected);
        if (unpacked.files.length > 0) {
          continue;
        }
      } catch {
        // Fall back to prettier + parse gate for non-bundle or unusual inputs
        optionalUnbundlerUsed = 'wakaru (fallback-to-prettier on error)';
      }
    }

    let formatted = raw;
    try {
      formatted = await prettierFormat(raw, { parser: 'babel', tabWidth: 2, printWidth: 100 });
    } catch {
      formatted = raw;
    }

    const parseOk = await verifyJsParses(formatted, 'js');
    if (!parseOk) {
      rejectedFiles.push(script.finalUrl);
      continue;
    }
    const relPath = `unbundled/clean/${script.id}-${baseName}`;
    await writeFileAtomic(join(rootDir, relPath), formatted);
    cleanFiles.push({
      outputPath: relPath,
      originalSource: script.finalUrl,
      sourceTier: 'compiled module',
      parseOk: true,
    });
  }

  return { cleanFiles, wakaruFiles, vendorSkippedFiles, rejectedFiles, optionalUnbundlerUsed };
}

function inferType(value: unknown, depth: number): string {
  if (depth > 4) return 'unknown';
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    if (value.length === 0) return 'unknown[]';
    const elementTypes = Array.from(new Set(value.slice(0, 20).map((item) => inferType(item, depth + 1))));
    return elementTypes.length === 1 ? `${elementTypes[0]}[]` : `Array<${elementTypes.join(' | ')}>`;
  }
  const t = typeof value;
  if (t === 'string' || t === 'number' || t === 'boolean') return t;
  if (t === 'object') {
    const obj = value as Record<string, unknown>;
    const entries = Object.keys(obj).sort().slice(0, 40).map((key) => {
      const safeKey = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : JSON.stringify(key);
      return `${safeKey}: ${inferType(obj[key], depth + 1)}`;
    });
    return entries.length === 0 ? 'Record<string, unknown>' : `{ ${entries.join('; ')} }`;
  }
  return 'unknown';
}

export function inferTypeScriptInterface(interfaceName: string, sample: unknown): string {
  const safeName = interfaceName.replace(/[^A-Za-z0-9_$]/g, '') || 'ApiPayload';
  const body = inferType(sample, 0);
  if (body.startsWith('{ ')) {
    const inner = body.slice(2, -2).split('; ').map((line) => `  ${line};`).join('\n');
    return `export interface ${safeName} {\n${inner}\n}`;
  }
  return `export type ${safeName} = ${body};`;
}
