import { createHash, randomBytes } from 'node:crypto';
import { mkdir, rename, writeFile, appendFile } from 'node:fs/promises';
import { dirname, posix } from 'node:path';
import type { SecretFinding, TrialLogEntry } from './types.ts';

const WINDOWS_RESERVED_NAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);

const SECRET_PATTERNS: readonly { readonly rule: string; readonly regex: RegExp }[] = [
  { rule: 'aws-access-key', regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { rule: 'private-key-block', regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g },
  { rule: 'github-token', regex: /\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60,})\b/g },
  { rule: 'stripe-live-key', regex: /\bsk_live_[A-Za-z0-9]{20,}\b/g },
  { rule: 'slack-token', regex: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g },
  { rule: 'anthropic-key', regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { rule: 'openai-key', regex: /\bsk-proj-[A-Za-z0-9_-]{20,}\b/g },
  { rule: 'google-api-key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/g },
];

export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export async function writeFileAtomic(filePath: string, data: Uint8Array | string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const suffix = `${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const tmpPath = `${filePath}.${suffix}`;
  await writeFile(tmpPath, data);
  await rename(tmpPath, filePath);
}

export async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  await writeFileAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export async function appendTrialLog(logPath: string, entry: TrialLogEntry): Promise<void> {
  await mkdir(dirname(logPath), { recursive: true });
  await appendFile(logPath, `${JSON.stringify(entry)}\n`, 'utf8');
}

export function normalizeUrl(raw: string, base?: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:') || trimmed.startsWith('javascript:')) {
    return null;
  }
  try {
    const parsed = base ? new URL(trimmed, base) : new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return null;
  }
}

export function sortQueryParams(urlObj: URL): string {
  const entries = Array.from(urlObj.searchParams.entries()).sort(([aKey, aVal], [bKey, bVal]) => {
    const keyDiff = aKey.localeCompare(bKey);
    return keyDiff !== 0 ? keyDiff : aVal.localeCompare(bVal);
  });
  const sorted = new URLSearchParams();
  for (const [k, v] of entries) {
    sorted.append(k, v);
  }
  const str = sorted.toString();
  return str ? `?${str}` : '';
}

function parseIpv4(host: string): readonly [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) {
    return null;
  }
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const n = Number(part);
    if (n < 0 || n > 255) {
      return null;
    }
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isForbiddenIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

export function isPrivateOrForbiddenHost(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!clean) return true;
  if (clean === 'localhost' || clean.endsWith('.localhost')) return true;

  const v4 = parseIpv4(clean);
  if (v4) {
    return isForbiddenIpv4(v4);
  }

  if (clean.includes(':')) {
    if (clean === '::' || clean === '::1') return true;
    if (clean.startsWith('fc') || clean.startsWith('fd') || clean.startsWith('fe8') || clean.startsWith('fe9') || clean.startsWith('fea') || clean.startsWith('feb')) {
      return true;
    }
    const mapped = clean.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped?.[1]) {
      const inner = parseIpv4(mapped[1]);
      if (inner && isForbiddenIpv4(inner)) return true;
    }
  }
  return false;
}

export function assertUrlAllowed(urlStr: string, allowLocal: boolean): URL {
  const parsed = new URL(urlStr);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  }
  if (!allowLocal && isPrivateOrForbiddenHost(parsed.hostname)) {
    throw new Error(`Blocked private/loopback host: ${parsed.hostname} (pass --allow-local for local fixtures)`);
  }
  return parsed;
}

export function slugifyRoute(urlStr: string): string {
  const parsed = new URL(urlStr);
  const rawPath = parsed.pathname === '/' ? 'home' : parsed.pathname.replace(/^\/+|\/+$/g, '');
  const sanitized = rawPath
    .toLowerCase()
    .replace(/[^a-z0-9/_-]+/g, '-')
    .replace(/\//g, '__')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'home';
  const baseSlug = WINDOWS_RESERVED_NAMES.has(sanitized) ? `r-${sanitized}` : sanitized;
  if (parsed.search || baseSlug.length > 64) {
    const hash = sha256Hex(`${parsed.pathname}${sortQueryParams(parsed)}`).slice(0, 8);
    return `${baseSlug.slice(0, 55)}-${hash}`;
  }
  return baseSlug;
}

export function sanitizeRelativePath(raw: string): string | null {
  const replaced = raw.replace(/\\/g, '/').trim();
  if (!replaced || replaced.includes('\0')) return null;
  if (/^[a-zA-Z]:/.test(replaced) || replaced.startsWith('/')) return null;
  const cleaned = replaced.replace(/^webpack:\/\/[^/]*\//, '').replace(/^\/+/, '');
  const normalized = posix.normalize(cleaned);
  if (!normalized || normalized === '.' || normalized.startsWith('..') || normalized.includes('/../')) {
    return null;
  }
  const segments = normalized.split('/').map((seg) => {
    const safe = seg.replace(/[<>:"|?*]/g, '_').replace(/[. ]+$/g, '');
    if (!safe || safe === '.' || safe === '..') return null;
    const stem = safe.split('.')[0]?.toLowerCase() ?? '';
    return WINDOWS_RESERVED_NAMES.has(stem) ? `_${safe}` : safe;
  });
  if (segments.some((s) => s === null)) {
    return null;
  }
  const joined = segments.join('/');
  if (joined.length > 180) {
    const extIdx = joined.lastIndexOf('.');
    const ext = extIdx > joined.lastIndexOf('/') ? joined.slice(extIdx, extIdx + 12) : '';
    return `${joined.slice(0, 140)}-${sha256Hex(joined).slice(0, 10)}${ext}`;
  }
  return joined;
}

export function canonicalJsonString(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonString(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonString(obj[k])}`).join(',')}}`;
}

export function redactSecret(match: string): string {
  if (match.length <= 10) return '[REDACTED]';
  return `${match.slice(0, 6)}...${match.slice(-4)}`;
}

export function scanSecrets(text: string, source: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  for (const { rule, regex } of SECRET_PATTERNS) {
    const matcher = new RegExp(regex.source, regex.flags);
    let m: RegExpExecArray | null;
    while ((m = matcher.exec(text)) !== null) {
      findings.push({
        rule,
        source,
        redactedPreview: redactSecret(m[0]),
      });
      if (findings.length >= 25) return findings;
    }
  }
  return findings;
}

export function toHeadersRecord(headers: Headers | Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  const entries = headers instanceof Headers ? headers.entries() : Object.entries(headers);
  for (const [key, value] of entries) {
    const name = key.toLowerCase();
    if (!['cookie', 'set-cookie', 'authorization', 'proxy-authorization'].includes(name)) out[name] = value;
  }
  return out;
}

export function isLikelyLoginRedirect(urlStr: string): boolean {
  try {
    const p = new URL(urlStr).pathname.toLowerCase();
    return /^\/(?:login|signin|sign-in|log-in|auth\/login|oauth\/authorize|account\/login)(?:\/|$)/.test(p);
  } catch {
    return false;
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
