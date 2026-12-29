import { createServer, type ServerResponse } from 'node:http';
import { readFile, readdir, realpath } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { renderGalleryHtml } from './gallery-ui.ts';
import { inferMimeType } from './integrity.ts';
import { interactionFiles } from './profiles.ts';
import { startIsolatedRunnerServer, type RunningServer } from './replay-server.ts';
import type { Manifest } from './types.ts';

const ALLOWED_FILE_PREFIXES = ['rebuild-pack/', 'unbundled/', '_tools/diffs/', 'raw/'] as const;

export interface GalleryServerOptions {
  readonly rootDir: string;
  readonly port?: number;
  readonly runnerPort?: number;
  readonly replayOrigin?: string | null;
  readonly host?: string;
}

export interface RunningGallery {
  readonly gallery: RunningServer;
  readonly runner: RunningServer;
  close(): Promise<void>;
}

function galleryCsp(runnerOrigin: string): string {
  return [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    `frame-src ${runnerOrigin}`,
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
  ].join('; ');
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const buf = Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(buf.byteLength),
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
  });
  res.end(buf);
}

async function readJsonSafe<T>(filePath: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(filePath, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

async function readTrialsSafe(filePath: string): Promise<unknown[]> {
  try {
    const raw = await readFile(filePath, 'utf8');
    return raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as unknown);
  } catch {
    return [];
  }
}

async function listRelativeFiles(
  baseAbs: string,
  subRel: string,
  tier: string,
): Promise<{ path: string; tier: string }[]> {
  const targetDir = join(baseAbs, subRel);
  const out: { path: string; tier: string }[] = [];

  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const rel = full.slice(baseAbs.length + 1).replace(/\\/g, '/');
        out.push({ path: rel, tier });
      }
    }
  };
  await walk(targetDir);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

export async function resolveSafeArtifactPath(rootReal: string, rawRel: string): Promise<string | null> {
  if (!rawRel || rawRel.includes('\0') || rawRel.includes('\\') || /^[a-zA-Z]:/.test(rawRel) || rawRel.startsWith('/')) {
    return null;
  }
  const normalized = rawRel.replace(/\/+/g, '/');
  if (normalized.split('/').some((seg) => seg === '..' || seg === '.')) {
    return null;
  }
  if (!ALLOWED_FILE_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
    return null;
  }
  const candidateAbs = resolve(rootReal, normalized);
  if (!candidateAbs.startsWith(rootReal + sep)) {
    return null;
  }
  try {
    const candidateReal = await realpath(candidateAbs);
    if (!candidateReal.startsWith(rootReal + sep)) {
      return null;
    }
    return candidateReal;
  } catch {
    return null;
  }
}

export async function startGalleryServer(options: GalleryServerOptions): Promise<RunningGallery> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 5173;
  const runnerPort = options.runnerPort ?? 4174;
  if (port !== 0 && runnerPort !== 0 && port === runnerPort) {
    throw new Error('Gallery port and isolated runner port must differ for origin isolation');
  }

  const rootReal = await realpath(resolve(options.rootDir));
  const runner = await startIsolatedRunnerServer(runnerPort, host);

  const server = createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url ?? '/', `http://${host}:${port || 80}`);
      if (reqUrl.pathname === '/' || reqUrl.pathname === '/index.html') {
        const html = renderGalleryHtml(runner.url, options.replayOrigin ?? null);
        const buf = Buffer.from(html, 'utf8');
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-length': String(buf.byteLength),
          'content-security-policy': galleryCsp(runner.url),
          'x-content-type-options': 'nosniff',
          'cache-control': 'no-store',
        });
        res.end(buf);
        return;
      }

      if (reqUrl.pathname === '/api/summary') {
        const manifest = await readJsonSafe<Manifest | null>(join(rootReal, 'manifest.json'), null);
        if (!manifest) {
          sendJson(res, 404, { error: 'manifest.json not found' });
          return;
        }
        const tokens = await readJsonSafe(join(rootReal, 'rebuild-pack', 'design', 'tokens.json'), { colors: [] });
        const assetsMap = await readJsonSafe(join(rootReal, 'rebuild-pack', 'design', 'assets-map.json'), { images: [], fonts: [], svgs: [] });
        const results = await readJsonSafe(join(rootReal, 'results.json'), null);
        const secrets = await readJsonSafe(join(rootReal, '_tools', 'secrets-scan.json'), { findingCount: null, findings: [] });
        const trials = await readTrialsSafe(join(rootReal, '_tools', 'trials.jsonl'));
        const interactionsBySlug: Record<string, unknown[]> = {};
        for (const rt of manifest.routes) {
          const files = interactionFiles(rt.rebuildPack);
          interactionsBySlug[rt.slug] = (await Promise.all(files.map(async file => {
            const path = await resolveSafeArtifactPath(rootReal, file);
            return path ? readJsonSafe<unknown[]>(path, []) : [];
          }))).flat();
        }
        sendJson(res, 200, { manifest, tokens, assetsMap, results, secrets, trials, interactionsBySlug });
        return;
      }

      if (reqUrl.pathname === '/api/code-index') {
        const [exact, wakaru, clean] = await Promise.all([
          listRelativeFiles(rootReal, 'unbundled/sourcemap', 'exact source'),
          listRelativeFiles(rootReal, 'unbundled/wakaru', 'wakaru'),
          listRelativeFiles(rootReal, 'unbundled/clean', 'clean'),
        ]);
        sendJson(res, 200, { files: [...exact, ...wakaru, ...clean] });
        return;
      }

      if (reqUrl.pathname === '/api/file') {
        const rawRel = reqUrl.searchParams.get('path') ?? '';
        const safeAbs = await resolveSafeArtifactPath(rootReal, rawRel);
        if (!safeAbs) {
          sendJson(res, 403, { error: 'Forbidden or missing artifact path' });
          return;
        }
        const bytes = await readFile(safeAbs);
        const mime = inferMimeType(`http://127.0.0.1/${rawRel}`);
        res.writeHead(200, {
          'content-type': mime,
          'content-length': String(bytes.byteLength),
          'content-security-policy': "sandbox; default-src 'none'",
          'x-content-type-options': 'nosniff',
          'cache-control': 'no-store',
        });
        res.end(bytes);
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: msg });
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, () => resolveListen());
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const gallery: RunningServer = {
    server,
    url: `http://${host}:${actualPort}`,
    port: actualPort,
    close: () =>
      new Promise<void>((resClose, rejClose) => {
        server.close((err) => (err ? rejClose(err) : resClose()));
        server.closeAllConnections();
      }),
  };

  return {
    gallery,
    runner,
    close: async () => {
      await Promise.allSettled([gallery.close(), runner.close()]);
    },
  };
}
