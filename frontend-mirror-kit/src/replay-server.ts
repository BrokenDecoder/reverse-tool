import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BlobStore } from './blob-store.ts';
import { decodeDocument, inferMimeType } from './integrity.ts';
import { buildOfflineCspHeader, externalPrefix, isAnalyticsUrl, rewriteCssOrigins, sanitizeHtmlForReplay } from './replay-sanitize.ts';
import type { ApiMockRecord, AssetRecord, Manifest } from './types.ts';
import { VariantIndex } from './variants.ts';
import { canonicalJsonString, sha256Hex, sortQueryParams } from './utils.ts';

const MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024;

const STATIC_ASSET_EXT_RE = /\.(?:js|mjs|cjs|css|wasm|woff2?|ttf|otf|png|jpe?g|webp|avif|gif|svg|ico|json|map|webmanifest)$/i;

export interface ReplayServerOptions {
  readonly rootDir: string;
  readonly profile?: string;
  readonly port?: number;
  readonly host?: string;
}

export interface RunningServer {
  readonly server: Server;
  readonly url: string;
  readonly port: number;
  close(): Promise<void>;
}

function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > MAX_REQUEST_BODY_BYTES) {
        reject(new Error('Request body exceeds 2 MiB limit'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function makeLookupKey(method: string, urlObj: URL, isRsc: boolean): string {
  return `${method.toUpperCase()} ${urlObj.origin}${urlObj.pathname}${sortQueryParams(urlObj)} rsc=${isRsc ? 1 : 0}`;
}

// Only relax the conventional millisecond cache buster for a recorded API
// fixture in the same profile. Keep all other parameters and exact keys intact.
function timestampKey(method: string, url: URL, profile: string): string | undefined {
  const values = url.searchParams.getAll('_');
  if (values.length !== 1 || !/^\d{13}$/.test(values[0]!)) return;
  const stable = new URL(url);
  stable.searchParams.delete('_');
  return JSON.stringify([profile, makeLookupKey(method, stable, false)]);
}

function extractGraphQlKey(bodyBuf: Buffer): { op?: string; varsHash?: string } {
  if (bodyBuf.byteLength === 0) return {};
  try {
    const parsed = JSON.parse(bodyBuf.toString('utf8')) as {
      operationName?: unknown;
      variables?: unknown;
    };
    const op = typeof parsed.operationName === 'string' ? parsed.operationName : undefined;
    const varsHash = sha256Hex(canonicalJsonString(parsed.variables ?? {}));
    return { op, varsHash };
  } catch {
    return {};
  }
}

function resolveRequestedUrl(rawReqUrl: string, targetOrigin: string): { urlObj: URL; proxiedExternal: boolean } {
  const local = new URL(rawReqUrl, 'http://127.0.0.1');
  const extMatch = local.pathname.match(/^\/__ext(?:-http)?\/([^/]+)(\/.*)?$/);
  if (extMatch?.[1]) {
    const host = extMatch[1];
    const path = extMatch[2] || '/';
    return {
      urlObj: new URL(`${local.pathname.startsWith('/__ext-http/') ? 'http' : 'https'}://${host}${path}${local.search}`),
      proxiedExternal: true,
    };
  }
  return {
    urlObj: new URL(`${targetOrigin}${local.pathname}${local.search}`),
    proxiedExternal: false,
  };
}

// Prefetch clients can discard an otherwise valid Flight stream if it lacks
// deployment metadata. Never forward arbitrary origin headers to localhost.
function componentHeaders(asset?: AssetRecord): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const name of ['x-vinext-rsc-compatibility-id', 'x-vinext-rsc-build-id', 'x-vinext-rendered-path-and-search']) {
    const value = asset?.responseHeaders?.[name];
    if (typeof value === 'string' && /^[\x20-\x7e]{1,2048}$/.test(value)) headers[name] = value;
  }
  return headers;
}

function sendBytes(
  res: ServerResponse,
  status: number,
  contentType: string,
  body: Uint8Array | string,
  extraHeaders?: Record<string, string>,
): void {
  const buf = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  res.writeHead(status, {
    'content-type': contentType,
    'content-length': String(buf.byteLength),
    'content-security-policy': buildOfflineCspHeader(),
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(buf);
}

export async function startReplayServer(options: ReplayServerOptions): Promise<RunningServer> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 4173;
  const manifestPath = join(options.rootDir, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Manifest;
  const store = new BlobStore(options.rootDir);

  const targetOrigin = manifest.targetOrigin;
  const profiles = new Set(manifest.viewports.map(v => v.name));
  if (options.profile !== undefined && !profiles.has(options.profile)) throw new Error('Unknown replay profile');
  const externalOriginsSet = new Set<string>();
  const preloadPaths = new Map<string, string>();
  const assetIndex = new VariantIndex<AssetRecord>();
  const observations = new Map<string, Set<string>>();

  for (const asset of manifest.assets) {
    try {
      for (const raw of [asset.url, asset.finalUrl]) {
        const origin = new URL(raw).origin;
        if (origin !== targetOrigin) externalOriginsSet.add(origin);
      }
    } catch {
      // Skip invalid URL
    }
    const isRsc = Boolean(asset.isRsc || asset.contentType.toLowerCase().includes('text/x-component'));
    for (const candidateUrl of new Set([asset.url, asset.finalUrl])) {
      try {
        const u = new URL(candidateUrl);
        const key = makeLookupKey(asset.method, u, isRsc);
        assetIndex.add(key, asset);
        if (asset.observedIn && candidateUrl === asset.finalUrl && asset.discoverySource === 'runtime-navigation') {
          const id = JSON.stringify([key, asset.status, asset.sha256, asset.varyBy]);
          const names = observations.get(id) ?? new Set<string>();
          for (const name of asset.observedIn) names.add(name);
          observations.set(id, names);
        }
        if (u.origin !== targetOrigin && asset.method === 'GET' &&
            (asset.resourceType === 'script' || asset.resourceType === 'stylesheet')) {
          preloadPaths.set(u.href, `${externalPrefix(u)}${u.pathname}${u.search}${u.hash}`);
        }
      } catch {
        // Ignore unparseable URL
      }
    }
  }

  const externalOrigins = Array.from(externalOriginsSet);
  const apiIndex = new VariantIndex<ApiMockRecord>();
  const timestampIndex = new VariantIndex<ApiMockRecord>();
  const graphqlIndex = new Map<string, VariantIndex<ApiMockRecord>>();

  for (const mock of manifest.apiMocks) {
    try {
      const u = new URL(mock.url);
      const key = makeLookupKey(mock.method, u, mock.matchKey.isRsc);
      if (mock.matchKey.graphqlOperation && mock.matchKey.variablesSha256) {
        const variants = graphqlIndex.get(key) ?? new VariantIndex<ApiMockRecord>();
        variants.add(`${mock.matchKey.graphqlOperation}::${mock.matchKey.variablesSha256}`, mock);
        graphqlIndex.set(key, variants);
      } else {
        // Existing captures store profile evidence on assets, not API mocks.
        const names = observations.get(JSON.stringify([key, mock.status, mock.sha256, mock.varyBy]));
        const fixture = !mock.observedIn && names ? { ...mock, observedIn: [...names] } : mock;
        apiIndex.add(key, fixture);
        if (!mock.matchKey.isRsc && u.searchParams.has('_')) {
          for (const name of fixture.observedIn ?? []) {
            const alias = timestampKey(mock.method, u, name);
            if (alias) timestampIndex.add(alias, fixture);
          }
        }
      }
    } catch {
      // Ignore malformed mock URL
    }
  }

  const rootKey = makeLookupKey('GET', new URL(`${targetOrigin}/`), false);

  const server = createServer(async (req, res) => {
    try {
      const rawUrl = req.url ?? '/';
      if (rawUrl.includes('\0')) {
        sendBytes(res, 400, 'text/plain; charset=utf-8', 'Bad request');
        return;
      }

      const method = (req.method ?? 'GET').toUpperCase();
      const isRsc = req.headers['rsc'] === '1';
      const { urlObj } = resolveRequestedUrl(rawUrl, targetOrigin);

      if (isAnalyticsUrl(urlObj.toString())) {
        res.writeHead(204, { 'content-security-policy': buildOfflineCspHeader() });
        res.end();
        return;
      }

      const key = makeLookupKey(method, urlObj, isRsc);
      const requested = req.headers['x-mirror-profile'] ?? options.profile;
      const profile = typeof requested === 'string' && profiles.has(requested) ? requested : undefined;
      const variants = graphqlIndex.get(key);
      let api = apiIndex.match(key, req.headers, profile);
      if (variants) {
        const gql = extractGraphQlKey(await readRequestBody(req));
        api = variants.match(`${gql.op}::${gql.varsHash}`, req.headers, profile);
        if (!api) {
          sendBytes(res, 404, 'text/plain; charset=utf-8', 'No matching GraphQL fixture');
          return;
        }
      } else if (profile && !isRsc && !apiIndex.has(key) && !assetIndex.has(key)) {
        const alias = timestampKey(method, urlObj, profile);
        if (alias) api = timestampIndex.match(alias, req.headers);
      }
      const asset = assetIndex.match(key, req.headers, profile);
      if (api) {
        const bytes = await store.getByBlobPath(api.blobPath);
        const headers = isRsc && asset?.sha256 === api.sha256 ? componentHeaders(asset) : undefined;
        sendBytes(res, api.status, inferMimeType(api.url, api.contentType), bytes, headers);
        return;
      }

      if (apiIndex.has(key) || (!asset && assetIndex.has(key))) {
        sendBytes(res, 404, 'text/plain; charset=utf-8', 'No unique captured representation');
        return;
      }

      if (asset) {
        const bytes = await store.getByBlobPath(asset.blobPath);
        const contentType = inferMimeType(asset.finalUrl, asset.contentType);
        const mimeLower = contentType.toLowerCase();

        if (mimeLower.includes('text/html') && !isRsc) {
          const sanitized = sanitizeHtmlForReplay(decodeDocument(bytes, asset), {
            targetOrigin,
            externalOrigins,
            injectShim: true,
          });
          sendBytes(res, asset.status, 'text/html; charset=utf-8', sanitized);
          return;
        }
        if (mimeLower.includes('text/css')) {
          const rewritten = rewriteCssOrigins(bytes.toString('utf8'), targetOrigin, externalOrigins);
          sendBytes(res, asset.status, 'text/css; charset=utf-8', rewritten);
          return;
        }
        // Bundlers also emit preload tables inside scripts. Only replace exact
        // captured URLs on replay, leaving the stored bytes and CSP intact.
        if (asset.resourceType === 'script' && preloadPaths.size && bytes.includes('://')) {
          const script = bytes.toString('latin1').replace(/(["'`])(https?:\/\/[^"'`\\\s]+)\1/g,
            (literal, quote: string, url: string) => {
              const path = preloadPaths.get(url);
              return path ? quote + path + quote : literal;
            });
          sendBytes(res, asset.status, contentType, Buffer.from(script, 'latin1'));
          return;
        }
        sendBytes(res, asset.status, contentType, bytes, isRsc ? componentHeaders(asset) : undefined);
        return;
      }

      const accept = String(req.headers['accept'] ?? '').toLowerCase();
      const rootDocAsset = assetIndex.match(rootKey, req.headers, profile);
      const looksLikeStaticAsset = STATIC_ASSET_EXT_RE.test(urlObj.pathname);
      if (method === 'GET' && !isRsc && !looksLikeStaticAsset && accept.includes('text/html') && rootDocAsset) {
        const bytes = await store.getByBlobPath(rootDocAsset.blobPath);
        const sanitized = sanitizeHtmlForReplay(decodeDocument(bytes, rootDocAsset), {
          targetOrigin,
          externalOrigins,
          injectShim: true,
        });
        sendBytes(res, 200, 'text/html; charset=utf-8', sanitized, { 'x-mirror-spa-fallback': '1' });
        return;
      }

      sendBytes(res, 404, 'text/plain; charset=utf-8', `Not captured: ${urlObj.pathname}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendBytes(res, 500, 'text/plain; charset=utf-8', `Replay error: ${msg}`);
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  return {
    server,
    url: `http://${host}:${actualPort}`,
    port: actualPort,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      }),
  };
}

export async function startIsolatedRunnerServer(port = 4174, host = '127.0.0.1'): Promise<RunningServer> {
  const runnerHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Isolated Component Preview Runner</title>
</head>
<body>
  <div id="preview-root" data-isolated-origin="true"></div>
</body>
</html>`;

  const server = createServer((_req, res) => {
    sendBytes(res, 200, 'text/html; charset=utf-8', runnerHtml);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  return {
    server,
    url: `http://${host}:${actualPort}`,
    port: actualPort,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
