import { isUtf8 } from 'node:buffer';
import type { AssetRecord, AssetStatus, ResourceKind } from './types.ts';

export function decodeDocument(bytes: Buffer, asset: AssetRecord): string {
  const encoding = asset.documentEncoding ?? 'utf-8';
  // Chromium can transcode declared HTML to UTF-8 for CDP. Without a declaration
  // the byte buffer can instead need the browser's sniffed document encoding.
  if (asset.discoverySource === 'runtime-navigation' && encoding.toLowerCase() !== 'utf-8') {
    const declared = /;\s*charset\s*=/i.test(asset.responseHeaders['content-type'] ?? '') ||
      /<meta\s[^>]*\bcharset\s*=/i.test(bytes.subarray(0, 1024).toString('latin1'));
    if (declared && isUtf8(bytes)) return new TextDecoder().decode(bytes);
  }
  return new TextDecoder(encoding).decode(bytes);
}

const EXTENSION_MIME: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.rsc': 'text/x-component; charset=utf-8',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
};

export type ExpectedKind = 'js' | 'css' | 'json' | 'wasm' | 'image' | 'font' | 'html' | 'other';

function extractExt(urlStr: string): string {
  try {
    const pathname = new URL(urlStr).pathname.toLowerCase();
    const slash = pathname.lastIndexOf('/');
    const dot = pathname.lastIndexOf('.');
    return dot > slash ? pathname.slice(dot) : '';
  } catch {
    return '';
  }
}

export function inferMimeType(urlStr: string, headerContentType?: string): string {
  const ext = extractExt(urlStr);
  const cleanedHeader = headerContentType?.trim() ?? '';
  if (ext === '.mjs' || ext === '.wasm' || ext === '.woff2') {
    return EXTENSION_MIME[ext]!;
  }
  if (cleanedHeader && !cleanedHeader.toLowerCase().startsWith('application/octet-stream')) {
    return cleanedHeader;
  }
  return EXTENSION_MIME[ext] ?? (cleanedHeader || 'application/octet-stream');
}

export function expectedKindFromUrl(urlStr: string): ExpectedKind {
  const ext = extractExt(urlStr);
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return 'js';
  if (ext === '.css') return 'css';
  if (ext === '.json' || ext === '.map' || ext === '.webmanifest') return 'json';
  if (ext === '.wasm') return 'wasm';
  if (ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.gif' || ext === '.webp' || ext === '.avif' || ext === '.svg' || ext === '.ico') return 'image';
  if (ext === '.woff2' || ext === '.woff' || ext === '.ttf' || ext === '.otf') return 'font';
  if (ext === '.html' || ext === '.htm' || ext === '') return 'html';
  return 'other';
}

export function resourceKindFromMimeOrUrl(urlStr: string, contentType: string, isRsc = false): ResourceKind {
  if (isRsc || contentType.toLowerCase().includes('text/x-component')) return 'fetch';
  const ext = extractExt(urlStr);
  const mime = contentType.toLowerCase();
  if (ext === '.map') return 'sourcemap';
  if (ext === '.wasm' || mime.includes('application/wasm')) return 'wasm';
  if (ext === '.webmanifest' || mime.includes('manifest+json')) return 'manifest';
  if (mime.includes('javascript') || mime.includes('ecmascript') || ext === '.js' || ext === '.mjs' || ext === '.cjs') return 'script';
  if (mime.includes('text/css') || ext === '.css') return 'stylesheet';
  if (mime.startsWith('image/') || ext === '.svg') return 'image';
  if (mime.startsWith('font/') || ext === '.woff2' || ext === '.woff' || ext === '.ttf' || ext === '.otf') return 'font';
  if (mime.startsWith('video/') || mime.startsWith('audio/')) return 'media';
  if (mime.includes('json')) return 'fetch';
  if (mime.includes('text/html')) return 'document';
  return 'other';
}

export function sniffIsHtmlFallback(bytes: Uint8Array, expected: ExpectedKind, contentType: string): boolean {
  if (expected === 'html' || expected === 'other') return false;
  const preview = Buffer.from(bytes.subarray(0, 256)).toString('utf8').trimStart().toLowerCase();
  const looksLikeHtml = preview.startsWith('<!doctype html') || preview.startsWith('<html') || preview.startsWith('<!--');
  const claimsHtml = contentType.toLowerCase().includes('text/html');
  return looksLikeHtml || claimsHtml;
}

export function validateMagicBytes(bytes: Uint8Array, urlStr: string, contentType: string): { ok: boolean; reason?: string } {
  const ext = extractExt(urlStr);
  const mime = contentType.split(';', 1)[0]!.trim().toLowerCase();
  if (ext === '.wasm' || mime.includes('application/wasm')) {
    const valid = bytes.byteLength >= 4 && bytes[0] === 0x00 && bytes[1] === 0x61 && bytes[2] === 0x73 && bytes[3] === 0x6d;
    return valid ? { ok: true } : { ok: false, reason: 'invalid wasm magic bytes' };
  }
  // Image CDNs can negotiate a different raster format at the same URL.
  const imageType = /^image\/(png|jpeg|gif|webp|avif)$/.test(mime) ? mime : EXTENSION_MIME[ext];
  if (imageType === 'image/avif') {
    const header = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const size = header.length >= 16 ? header.readUInt32BE(0) : 0;
    if (size >= 16 && size <= header.length && header.toString('latin1', 4, 8) === 'ftyp') {
      // The major brand and compatible brands are separated by the minor version.
      for (let i = 8; i + 4 <= size; i += 4) {
        if (i === 12) continue;
        const brand = header.toString('latin1', i, i + 4);
        if (brand === 'avif' || brand === 'avis') return { ok: true };
      }
    }
    return { ok: false, reason: 'invalid avif magic bytes' };
  }
  if (imageType === 'image/png') {
    const valid = bytes.byteLength >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
    return valid ? { ok: true } : { ok: false, reason: 'invalid png magic bytes' };
  }
  if (ext === '.woff2' || mime === 'font/woff2') {
    const valid = bytes.byteLength >= 4 && bytes[0] === 0x77 && bytes[1] === 0x4f && bytes[2] === 0x46 && bytes[3] === 0x32;
    return valid ? { ok: true } : { ok: false, reason: 'invalid woff2 magic bytes' };
  }
  if (imageType === 'image/jpeg') {
    const valid = bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    return valid ? { ok: true } : { ok: false, reason: 'invalid jpeg magic bytes' };
  }
  if (imageType === 'image/gif') {
    const valid = bytes.byteLength >= 4 && Buffer.from(bytes.subarray(0, 4)).toString('ascii') === 'GIF8';
    return valid ? { ok: true } : { ok: false, reason: 'invalid gif magic bytes' };
  }
  if (imageType === 'image/webp') {
    const valid =
      bytes.byteLength >= 12 &&
      Buffer.from(bytes.subarray(0, 4)).toString('ascii') === 'RIFF' &&
      Buffer.from(bytes.subarray(8, 12)).toString('ascii') === 'WEBP';
    return valid ? { ok: true } : { ok: false, reason: 'invalid webp magic bytes' };
  }
  return { ok: true };
}

export interface IntegrityCheckInput {
  readonly requestType?: string;
  readonly url: string;
  readonly status: number;
  readonly contentType: string;
  readonly bytes: Uint8Array;
  readonly declaredContentLength?: number | null;
  readonly contentEncoding?: string;
}

export interface IntegrityCheckResult {
  readonly ok: boolean;
  readonly status: AssetStatus;
  readonly reason?: string;
}

export function validateCapturedAsset(input: IntegrityCheckInput): IntegrityCheckResult {
  if (input.status === 401 || input.status === 403) {
    return { ok: false, status: 'locked', reason: `HTTP ${input.status}` };
  }
  if (input.status === 404 || input.status === 410) {
    return { ok: false, status: 'missing', reason: `HTTP ${input.status}` };
  }
  if (input.status < 200 || input.status >= 300) {
    return { ok: false, status: 'error', reason: `HTTP ${input.status}` };
  }
  const expected = expectedKindFromUrl(input.url);
  // Only accept an explicitly empty acknowledgement, never a missing file or JSON payload.
  const emptyAck = (input.requestType === 'fetch' || input.requestType === 'xhr') &&
    input.status === 200 && input.declaredContentLength === 0 &&
    (expected === 'other' || (expected === 'html' && !extractExt(input.url))) &&
    /^(?:text\/plain|application\/octet-stream)(?:;|$)/i.test(input.contentType);
  if (input.bytes.byteLength === 0 && input.status !== 204 && input.status !== 205 && !emptyAck) {
    return { ok: false, status: 'empty', reason: 'empty response body' };
  }
  const isEncoded = Boolean(input.contentEncoding && input.contentEncoding.toLowerCase() !== 'identity');
  if (
    !isEncoded &&
    typeof input.declaredContentLength === 'number' &&
    input.declaredContentLength > 0 &&
    input.bytes.byteLength < input.declaredContentLength
  ) {
    return {
      ok: false,
      status: 'truncated',
      reason: `body ${input.bytes.byteLength} < Content-Length ${input.declaredContentLength}`,
    };
  }
  if (sniffIsHtmlFallback(input.bytes, expected, input.contentType)) {
    return { ok: false, status: 'spa-fallback', reason: `HTML returned for ${expected} URL` };
  }
  const magic = validateMagicBytes(input.bytes, input.url, input.contentType);
  if (!magic.ok) {
    return { ok: false, status: 'corrupt', reason: magic.reason };
  }
  return { ok: true, status: 'ok' };
}
