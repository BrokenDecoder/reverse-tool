import { parse as parseHtml } from 'parse5';
import { parseSync as parseJs } from 'oxc-parser';
import { transform as transformCss } from 'lightningcss';
import type { BlobStore } from './blob-store.ts';
import type { ResumableFetcher } from './fetcher.ts';
import { decodeDocument } from './integrity.ts';
import type { AssetRecord } from './types.ts';
import { normalizeUrl } from './utils.ts';
import { assetScope } from './capture-policy.ts';

interface HtmlNode {
  nodeName?: string;
  attrs?: { name: string; value: string }[];
  childNodes?: HtmlNode[];
  value?: string;
  content?: HtmlNode;
}

const ASSET_EXT_RE = /\.(?:js|mjs|cjs|css|wasm|woff2?|ttf|otf|png|jpe?g|webp|avif|gif|svg|ico|json|map|webmanifest)(?:[?#].*)?$/i;
const NON_ROUTE_EXT_RE = /\.(?:js|mjs|cjs|css|wasm|woff2?|ttf|otf|png|jpe?g|webp|avif|gif|svg|ico|json|map|webmanifest|pdf|zip|gz|tar|xml|txt|mp4|webm|mp3)(?:[?#].*)?$/i;

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

export function isPageRoute(url: string, targetOrigin: string): boolean {
  const parsed = new URL(url);
  return parsed.origin === targetOrigin && !parsed.username && !parsed.password && !NON_ROUTE_EXT_RE.test(parsed.pathname);
}

export function parseRobotsSitemaps(robotsTxt: string, targetOrigin: string): string[] {
  const sitemaps = new Set<string>();
  for (const line of robotsTxt.split(/\r?\n/)) {
    const match = line.match(/^\s*sitemap\s*:\s*(\S+)\s*$/i);
    if (!match?.[1]) continue;
    const norm = normalizeUrl(match[1], targetOrigin);
    if (!norm) continue;
    try {
      if (new URL(norm).origin === targetOrigin) {
        sitemaps.add(norm);
      }
    } catch {
      // Skip malformed URL
    }
  }
  return Array.from(sitemaps);
}

export function extractRoutesFromSitemap(xml: string, targetOrigin: string): {
  routes: string[];
  nestedSitemaps: string[];
} {
  const routes = new Set<string>();
  const nestedSitemaps = new Set<string>();

  const sitemapBlocks = xml.match(/<sitemap\b[^>]*>[\s\S]*?<\/sitemap>/gi) ?? [];
  for (const block of sitemapBlocks) {
    const locMatch = block.match(/<loc\b[^>]*>([\s\S]*?)<\/loc>/i);
    if (!locMatch?.[1]) continue;
    const norm = normalizeUrl(decodeXmlEntities(locMatch[1].trim()), targetOrigin);
    if (norm) {
      try {
        if (new URL(norm).origin === targetOrigin) {
          nestedSitemaps.add(norm);
        }
      } catch {
        // Skip invalid URL
      }
    }
  }

  const urlBlocks = xml.match(/<url\b[^>]*>[\s\S]*?<\/url>/gi) ?? [];
  for (const block of urlBlocks) {
    const locMatch = block.match(/<loc\b[^>]*>([\s\S]*?)<\/loc>/i);
    if (!locMatch?.[1]) continue;
    const norm = normalizeUrl(decodeXmlEntities(locMatch[1].trim()), targetOrigin);
    if (!norm) continue;
    try {
        if (isPageRoute(norm, targetOrigin)) {
        routes.add(norm);
      }
    } catch {
      // Skip invalid URL
    }
  }

  return {
    routes: Array.from(routes),
    nestedSitemaps: Array.from(nestedSitemaps),
  };
}

function getAttr(node: HtmlNode, name: string): string | undefined {
  return node.attrs?.find((a) => a.name.toLowerCase() === name)?.value;
}

function parseSrcsetUrls(srcset: string): string[] {
  return srcset
    .split(',')
    .map((part) => part.trim().split(/\s+/)[0] ?? '')
    .filter(Boolean);
}

function collectCssFallbackUrls(css: string): string[] {
  const urls: string[] = [];
  const urlRe = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;
  let m: RegExpExecArray | null;
  while ((m = urlRe.exec(css)) !== null) {
    if (m[2]) urls.push(m[2]);
  }
  const importRe = /@import\s+(?:url\(\s*)?['"]([^'"]+)['"]/gi;
  while ((m = importRe.exec(css)) !== null) {
    if (m[1]) urls.push(m[1]);
  }
  return urls;
}

export function extractUrlsFromCss(css: string, baseUrl: string): string[] {
  const found = new Set<string>();
  const add = (raw: string | undefined): void => {
    if (!raw) return;
    const norm = normalizeUrl(raw, baseUrl);
    if (norm) found.add(norm);
  };

  try {
    const cssBuffer = Buffer.from(css, 'utf8');
    transformCss({
      filename: 'input.css',
      code: cssBuffer,
      visitor: {
        Url(u) {
          add(u.url);
          return u;
        },
        Rule: {
          import(rule) {
            add(rule.value.url);
            return rule;
          },
        },
      },
    });
  } catch {
    for (const raw of collectCssFallbackUrls(css)) {
      add(raw);
    }
  }
  for (const raw of collectCssFallbackUrls(css)) {
    add(raw);
  }
  return Array.from(found);
}

function extractStringLiteral(node: unknown): string | null {
  if (!node || typeof node !== 'object') return null;
  const n = node as Record<string, unknown>;
  if (n.type === 'Literal' && typeof n.value === 'string') return n.value;
  if (n.type === 'TemplateLiteral' && Array.isArray(n.expressions) && n.expressions.length === 0 && Array.isArray(n.quasis)) {
    const first = n.quasis[0] as { value?: { cooked?: string; raw?: string } } | undefined;
    return first?.value?.cooked ?? first?.value?.raw ?? null;
  }
  return null;
}

function walkAst(node: unknown, visit: (n: Record<string, unknown>) => void): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkAst(item, visit);
    return;
  }
  const obj = node as Record<string, unknown>;
  if (typeof obj.type === 'string') {
    visit(obj);
  }
  for (const key of Object.keys(obj)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'span') continue;
    walkAst(obj[key], visit);
  }
}

function isAssetLikeString(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 500 || /\s/.test(trimmed)) return false;
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://') || trimmed.startsWith('/') || trimmed.startsWith('./') || trimmed.startsWith('../')) {
    return ASSET_EXT_RE.test(trimmed);
  }
  return false;
}

// A standalone Flight stream may contain explicit preload hints that Chromium
// doesn't request until a subsequent state. Ignore unrelated component data.
function flightPreloads(text: string, base: string): Set<string> {
  const result = new Set<string>();
  for (const row of text.matchAll(/^[\da-f]*:HL(\[[^\r\n]*\])\r?$/gim)) {
    try {
      const [href, kind] = JSON.parse(row[1]!);
      if (typeof href !== 'string' || !['image', 'style', 'font', 'script'].includes(kind)) continue;
      const url = normalizeUrl(href, base);
      if (url && !new URL(url).username && !new URL(url).password) result.add(url);
    } catch { /* Ignore truncated or non-JSON hints. */ }
  }
  return result;
}

function extractRscFlightUrls(text: string, add: (raw: string) => void): void {
  const chunkPushRe = /self\.__next_f\.push\(\s*\[\s*\d+\s*,\s*"((?:\\.|[^"\\])*)"\s*\]\s*\)/g;
  let m: RegExpExecArray | null;
  while ((m = chunkPushRe.exec(text)) !== null) {
    if (!m[1]) continue;
    try {
      const decoded = JSON.parse(`"${m[1]}"`) as string;
      const assetMatchRe = /\/_next\/static\/[A-Za-z0-9._\-\/]+\.(?:js|mjs|css|woff2?|png|jpe?g|webp|svg|json)/g;
      let am: RegExpExecArray | null;
      while ((am = assetMatchRe.exec(decoded)) !== null) {
        add(am[0]);
      }
    } catch {
      // Skip malformed flight slice
    }
  }
}

function collectWebpackChunkUrls(
  publicPath: string | null,
  chunkMaps: readonly Record<string, string>[],
  suffix: string | null,
  add: (raw: string) => void,
): void {
  const base = publicPath ?? '/';
  for (const map of chunkMaps) {
    for (const [chunkId, hash] of Object.entries(map)) {
      if (!hash) continue;
      if (suffix) {
        add(`${base}${chunkId}.${hash}${suffix}`);
      } else if (hash.endsWith('.js') || hash.endsWith('.css')) {
        add(`${base}${hash}`);
      }
    }
  }
}

export function sourceMapAnnotation(code: string, css: boolean): string | undefined {
  if (!code.includes('sourceMappingURL=')) return;
  const comments = css ? Array.from(code.matchAll(/\/\*([#@]\s*sourceMappingURL=[^*]+)\*\//g), m => m[1]!)
    : parseJs('module.js', code, { sourceType: 'unambiguous' }).comments.map(c => c.value);
  return lastSourceMap(comments);
}

function lastSourceMap(comments: string[]): string | undefined {
  for (const text of comments.reverse()) {
    const match = /^[#@]\s*sourceMappingURL=(\S+)\s*$/.exec(text);
    if (match) return match[1];
  }
}

export function extractUrlsFromJs(code: string, baseUrl: string, mapHeader?: string): {
  urls: string[];
  sourceMapUrl: string | null;
} {
  const found = new Set<string>();
  let sourceMapUrl: string | null = null;
  const add = (raw: string | null | undefined): void => {
    if (!raw) return;
    const norm = normalizeUrl(raw, baseUrl);
    if (norm) found.add(norm);
  };

  extractRscFlightUrls(code, add);

  const parsed = parseJs('module.js', code, { sourceType: 'unambiguous' });
  const annotation = mapHeader ?? lastSourceMap(parsed.comments.map(c => c.value));
  if (annotation) {
    sourceMapUrl = normalizeUrl(annotation, baseUrl);
    if (sourceMapUrl) found.add(sourceMapUrl);
  }
  let webpackPublicPath: string | null = null;
  let webpackChunkSuffix: string | null = null;
  const webpackChunkMaps: Record<string, string>[] = [];

  walkAst(parsed.program, (n) => {
    const type = n.type;
    if (type === 'ImportDeclaration' || type === 'ExportNamedDeclaration' || type === 'ExportAllDeclaration') {
      add(extractStringLiteral(n.source));
      return;
    }
    if (type === 'ImportExpression') {
      add(extractStringLiteral(n.source));
      return;
    }
    if (type === 'NewExpression' && n.callee && typeof n.callee === 'object') {
      const callee = n.callee as Record<string, unknown>;
      const args = Array.isArray(n.arguments) ? n.arguments : [];
      if (callee.type === 'Identifier' && (callee.name === 'Worker' || callee.name === 'SharedWorker')) {
        add(extractStringLiteral(args[0]));
      }
      if (callee.type === 'Identifier' && callee.name === 'URL' && args.length >= 1) {
        const candidate = extractStringLiteral(args[0]);
        if (candidate && isAssetLikeString(candidate)) add(candidate);
      }
      return;
    }
    if (type === 'CallExpression' && n.callee && typeof n.callee === 'object') {
      const callee = n.callee as Record<string, unknown>;
      const args = Array.isArray(n.arguments) ? n.arguments : [];
      if (callee.type === 'Identifier' && callee.name === 'fetch') {
        const candidate = extractStringLiteral(args[0]);
        if (candidate && isAssetLikeString(candidate)) add(candidate);
      }
      const depsArg = args[1] as Record<string, unknown> | undefined;
      if (callee.type === 'Identifier' && callee.name === '__vite__mapDeps' && depsArg?.type === 'ArrayExpression' && Array.isArray(depsArg.elements)) {
        for (const el of depsArg.elements) {
          const s = extractStringLiteral(el);
          if (s) add(s);
        }
      }
      return;
    }
    if (type === 'FunctionDeclaration' && n.id && (n.id as Record<string, unknown>).name === '__vite__mapDeps') {
      walkAst(n.body, (inner) => {
        if (inner.type === 'ArrayExpression' && Array.isArray(inner.elements)) {
          for (const el of inner.elements) {
            const s = extractStringLiteral(el);
            if (s && ASSET_EXT_RE.test(s)) add(s);
          }
        }
      });
      return;
    }
    if (type === 'VariableDeclarator' && n.id && (n.id as Record<string, unknown>).name === '__vite__mapDeps') {
      walkAst(n.init, (inner) => {
        if (inner.type === 'ArrayExpression' && Array.isArray(inner.elements)) {
          for (const el of inner.elements) {
            const s = extractStringLiteral(el);
            if (s && ASSET_EXT_RE.test(s)) add(s);
          }
        }
      });
      return;
    }
    if (type === 'AssignmentExpression' && n.left && typeof n.left === 'object') {
      const left = n.left as Record<string, unknown>;
      if (left.type === 'MemberExpression' && left.property && typeof left.property === 'object') {
        const propName = (left.property as Record<string, unknown>).name;
        if (propName === 'p') {
          const p = extractStringLiteral(n.right);
          if (p) webpackPublicPath = p;
        }
        if (propName === 'u' || propName === 'miniCssF') {
          const extSuffix = propName === 'miniCssF' ? '.css' : '.js';
          walkAst(n.right, (inner) => {
            if (inner.type === 'Literal' && typeof inner.value === 'string' && inner.value.endsWith(extSuffix)) {
              webpackChunkSuffix = inner.value.startsWith('.') ? inner.value : extSuffix;
            }
            if (inner.type === 'ObjectExpression' && Array.isArray(inner.properties)) {
              const map: Record<string, string> = {};
              for (const prop of inner.properties) {
                const pObj = prop as Record<string, unknown>;
                const k = pObj.key as Record<string, unknown> | undefined;
                const key = typeof k?.name === 'string' ? k.name : typeof k?.value === 'string' || typeof k?.value === 'number' ? String(k.value) : null;
                const val = extractStringLiteral(pObj.value);
                if (key && val && /^[A-Za-z0-9._\-\/]+$/.test(val)) {
                  map[key] = val;
                }
              }
              if (Object.keys(map).length > 0) webpackChunkMaps.push(map);
            }
          });
        }
      }
      return;
    }
    if (type === 'Literal' && typeof n.value === 'string') {
      const v = n.value;
      if (v.startsWith('/_next/static/') || v.startsWith('/_nuxt/') || v.startsWith('/_app/immutable/') || v.startsWith('/assets/')) {
        if (ASSET_EXT_RE.test(v)) add(v);
      } else if (v.startsWith('static/chunks/') && ASSET_EXT_RE.test(v)) {
        add(`/_next/${v}`);
      }
    }
  });

  collectWebpackChunkUrls(webpackPublicPath, webpackChunkMaps, webpackChunkSuffix, add);

  return { urls: Array.from(found), sourceMapUrl };
}

function collectText(node: HtmlNode): string {
  if (typeof node.value === 'string') return node.value;
  if (!node.childNodes) return '';
  return node.childNodes.map((c) => collectText(c)).join('');
}

export function extractUrlsFromHtml(html: string, baseUrl: string): {
  urls: string[];
  sameOriginRoutes: string[];
  buildId: string | null;
} {
  const doc = parseHtml(html) as unknown as HtmlNode;
  const origin = new URL(baseUrl).origin;
  const urls = new Set<string>();
  const routes = new Set<string>();
  let effectiveBase = baseUrl;
  let buildId: string | null = null;

  const addAsset = (raw: string | undefined): void => {
    if (!raw) return;
    const norm = normalizeUrl(raw, effectiveBase);
    if (norm) urls.add(norm);
  };

  const walk = (node: HtmlNode): void => {
    const tag = node.nodeName?.toLowerCase() ?? '';
    if (tag === 'base') {
      const href = getAttr(node, 'href');
      const nextBase = href ? normalizeUrl(href, baseUrl) : null;
      if (nextBase) effectiveBase = nextBase;
    } else if (tag === 'script') {
      addAsset(getAttr(node, 'src'));
      const type = (getAttr(node, 'type') ?? '').toLowerCase();
      const id = getAttr(node, 'id') ?? '';
      const text = collectText(node);
      if (type === 'importmap' && text.trim()) {
        try {
          const map = JSON.parse(text) as { imports?: Record<string, string>; scopes?: Record<string, Record<string, string>> };
          for (const v of Object.values(map.imports ?? {})) addAsset(v);
          for (const scope of Object.values(map.scopes ?? {})) {
            for (const v of Object.values(scope)) addAsset(v);
          }
        } catch {
          // Ignore invalid importmap
        }
      } else if (id === '__NEXT_DATA__' && text.trim()) {
        try {
          const data = JSON.parse(text) as { buildId?: string };
          if (typeof data.buildId === 'string' && data.buildId) {
            buildId = data.buildId;
            addAsset(`/_next/static/${data.buildId}/_buildManifest.js`);
            addAsset(`/_next/static/${data.buildId}/_ssgManifest.js`);
          }
        } catch {
          // Ignore malformed __NEXT_DATA__
        }
      } else if (text.trim() && !type.includes('json') && !type.includes('ld+json')) {
        for (const u of extractUrlsFromJs(text, effectiveBase).urls) urls.add(u);
      }
    } else if (tag === 'link') {
      const rel = (getAttr(node, 'rel') ?? '').toLowerCase();
      if (
        rel.includes('stylesheet') ||
        rel.includes('preload') ||
        rel.includes('modulepreload') ||
        rel.includes('icon') ||
        rel.includes('manifest') ||
        rel.includes('prefetch')
      ) {
        addAsset(getAttr(node, 'href'));
      }
      const imagesrcset = getAttr(node, 'imagesrcset');
      if (imagesrcset) {
        for (const u of parseSrcsetUrls(imagesrcset)) addAsset(u);
      }
    } else if (tag === 'img' || tag === 'source') {
      addAsset(getAttr(node, 'src'));
      addAsset(getAttr(node, 'data-src'));
      const srcset = getAttr(node, 'srcset') ?? getAttr(node, 'data-srcset');
      if (srcset) {
        for (const u of parseSrcsetUrls(srcset)) addAsset(u);
      }
    } else if (tag === 'video') {
      addAsset(getAttr(node, 'src'));
      addAsset(getAttr(node, 'poster'));
    } else if (tag === 'audio' || tag === 'iframe' || tag === 'embed') {
      addAsset(getAttr(node, 'src'));
    } else if (tag === 'object') {
      addAsset(getAttr(node, 'data'));
    } else if (tag === 'meta') {
      const prop = (getAttr(node, 'property') ?? getAttr(node, 'name') ?? '').toLowerCase();
      if (prop === 'og:image' || prop === 'twitter:image') {
        addAsset(getAttr(node, 'content'));
      }
    } else if (tag === 'a') {
      const href = getAttr(node, 'href');
      const norm = href ? normalizeUrl(href, effectiveBase) : null;
      if (norm && new URL(norm).origin === origin) {
        routes.add(norm);
      }
    } else if (tag === 'style') {
      for (const u of extractUrlsFromCss(collectText(node), effectiveBase)) urls.add(u);
    }

    const inlineStyle = getAttr(node, 'style');
    if (inlineStyle) {
      for (const u of extractUrlsFromCss(inlineStyle, effectiveBase)) urls.add(u);
    }

    for (const child of node.childNodes ?? []) walk(child);
    if (node.content) walk(node.content);
  };

  walk(doc);
  return {
    urls: Array.from(urls),
    sameOriginRoutes: Array.from(routes),
    buildId,
  };
}

export interface DiscoverOptions {
  readonly store: BlobStore;
  readonly fetcher: ResumableFetcher;
  readonly targetOrigin: string;
  readonly existingAssets: readonly AssetRecord[];
  readonly maxRounds?: number;
  readonly maxTotalAssets?: number;
  readonly includeExternalAssets?: boolean;
  readonly assetOrigins?: readonly string[];
  readonly seedFiles?: readonly string[];
}

export interface DiscoverResult {
  readonly addedAssets: readonly AssetRecord[];
  readonly updatedSourceMapLinks: Readonly<Record<string, string>>;
  readonly rejectedSpaFallbacks: number;
  readonly lockedSkipped: number;
  readonly errors: number;
  readonly roundsRun: number;
}

export async function discoverAndFetch(options: DiscoverOptions): Promise<DiscoverResult> {
  const maxRounds = options.maxRounds ?? 4;
  const maxTotalAssets = options.maxTotalAssets ?? 500;
  const scope = assetScope(options.targetOrigin, options.assetOrigins, options.includeExternalAssets, options.fetcher.allowLocal);
  const allowed = (url: URL) => scope.allows(url) && (url.origin === options.targetOrigin || ASSET_EXT_RE.test(url.pathname));

  const knownUrls = new Set(options.existingAssets.map((a) => a.url));
  for (const a of options.existingAssets) knownUrls.add(a.finalUrl);
  const wanted = (url: string) => !knownUrls.has(url) && allowed(new URL(url));

  const allAssets: AssetRecord[] = [...options.existingAssets];
  const addedAssets: AssetRecord[] = [];
  const sourceMapOwnerByAssetId = new Map<string, string>();
  let rejectedSpaFallbacks = 0;
  let lockedSkipped = 0;
  let errors = 0;
  let nextIdNum = allAssets.reduce((max, a) => Math.max(max, Number(/^asset-(\d+)$/.exec(a.id)?.[1] ?? 0)), 0) + 1;
  let roundsRun = 0;

  const scannedAssetIds = new Set<string>();
  const pendingSeed = new Set<string>();

  for (const seed of options.seedFiles ?? ['/robots.txt', '/sitemap.xml', '/manifest.webmanifest']) {
    const seedUrl = normalizeUrl(seed, options.targetOrigin);
    if (seedUrl && wanted(seedUrl)) pendingSeed.add(seedUrl);
  }

  for (let round = 1; round <= maxRounds; round++) {
    if (allAssets.length >= maxTotalAssets) break;
    const toFetch = new Set<string>();
    const preloads = new Set<string>();
    if (round === 1) {
      for (const s of pendingSeed) toFetch.add(s);
    }

    for (const asset of allAssets) {
      if (scannedAssetIds.has(asset.id)) continue;
      scannedAssetIds.add(asset.id);
      if (asset.decodedBytes > 10 * 1024 * 1024) continue;

      const smHeader = asset.responseHeaders['sourcemap'] ?? asset.responseHeaders['x-sourcemap'];
      if (smHeader) {
        const smUrl = normalizeUrl(smHeader, asset.finalUrl);
        if (smUrl) {
          sourceMapOwnerByAssetId.set(asset.id, smUrl);
          if (wanted(smUrl)) toFetch.add(smUrl);
        }
      }

      const flight = asset.isRsc || /^text\/x-component\b/i.test(asset.contentType);
      if (!flight && !['document', 'stylesheet', 'script', 'manifest'].includes(asset.resourceType) && !asset.finalUrl.endsWith('manifest.json')) continue;
      let text: string;
      try {
        const bytes = await options.store.getByBlobPath(asset.blobPath);
        text = asset.resourceType === 'document' ? decodeDocument(bytes, asset) : bytes.toString('utf8');
      } catch {
        continue;
      }

      if (flight) {
        for (const u of flightPreloads(text, asset.finalUrl)) {
          if (wanted(u)) preloads.add(u);
        }
      } else if (asset.resourceType === 'document') {
        const htmlRes = extractUrlsFromHtml(text, asset.finalUrl);
        for (const u of htmlRes.urls) {
          if (wanted(u)) {
            toFetch.add(u);
          }
        }
      } else if (asset.resourceType === 'stylesheet') {
        const ref = smHeader ?? sourceMapAnnotation(text, true);
        const mapUrl = ref && normalizeUrl(ref, asset.finalUrl);
        if (mapUrl) {
          sourceMapOwnerByAssetId.set(asset.id, mapUrl);
          if (wanted(mapUrl)) toFetch.add(mapUrl);
        }
        for (const u of extractUrlsFromCss(text, asset.finalUrl)) {
          if (wanted(u)) {
            toFetch.add(u);
          }
        }
      } else if (asset.resourceType === 'script') {
        const jsRes = extractUrlsFromJs(text, asset.finalUrl, smHeader);
        if (jsRes.sourceMapUrl) {
          sourceMapOwnerByAssetId.set(asset.id, jsRes.sourceMapUrl);
        }
        for (const u of jsRes.urls) {
          if (wanted(u)) {
            toFetch.add(u);
          }
        }
      } else if (asset.resourceType === 'manifest' || asset.finalUrl.endsWith('manifest.json')) {
        try {
          const json = JSON.parse(text) as Record<string, unknown>;
          const icons = Array.isArray(json.icons) ? json.icons : [];
          for (const ic of icons) {
            const src = (ic as { src?: unknown }).src;
            if (typeof src === 'string') {
              const u = normalizeUrl(src, asset.finalUrl);
              if (u && wanted(u)) toFetch.add(u);
            }
          }
        } catch {
          // Non-JSON manifest ignored
        }
      }
    }

    if (!preloads.size && !toFetch.size) break;
    roundsRun = round;
    const remainingCapacity = Math.max(0, maxTotalAssets - allAssets.length);
    const batchUrls = [...new Set([...preloads, ...toFetch])].slice(0, remainingCapacity);
    for (const u of batchUrls) knownUrls.add(u);

    const res = await options.fetcher.fetchBatch(batchUrls, nextIdNum, `static-discovery-round-${round}`, allowed);
    nextIdNum += batchUrls.length;
    rejectedSpaFallbacks += res.rejectedSpaFallbacks;
    lockedSkipped += res.lockedSkipped;
    errors += res.errors;

    for (const rec of [...res.records, ...res.cachedRecords]) {
      allAssets.push(rec);
      addedAssets.push(rec);
    }
  }

  const updatedSourceMapLinks: Record<string, string> = {};
  const sourceMapByUrl = new Map<string, string>();
  for (const asset of allAssets) {
    if (asset.method !== 'GET') continue;
    sourceMapByUrl.set(asset.url, asset.id);
    sourceMapByUrl.set(asset.finalUrl, asset.id);
  }
  for (const [assetId, smUrl] of sourceMapOwnerByAssetId.entries()) {
    const smId = sourceMapByUrl.get(smUrl);
    if (smId) {
      updatedSourceMapLinks[assetId] = smId;
    }
  }

  return {
    addedAssets,
    updatedSourceMapLinks,
    rejectedSpaFallbacks,
    lockedSkipped,
    errors,
    roundsRun,
  };
}
