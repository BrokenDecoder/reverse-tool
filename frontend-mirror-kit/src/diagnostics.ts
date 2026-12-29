import type { FailureGroup, IntegritySummary, Manifest, VerificationViewportResult } from './types.ts';

export function accessSummary(manifest: Manifest) {
  const blocks = manifest.coverage?.accessBlocks;
  if (!blocks) return undefined; // Older captures did not check access.
  const total = manifest.routes.length * manifest.viewports.length;
  const eligible = manifest.routes.reduce((count, route) => count + manifest.viewports.filter(vp =>
    !blocks.some(b => b.routeSlug === route.slug && b.viewport === vp.name)).length, 0);
  return { eligible, total };
}

// Keep raw evidence in its existing location. Summaries contain fixed categories
// and bounded URL examples without userinfo, query strings, or fragments.
function group(entries: Iterable<{ reason: string; url?: string }>): FailureGroup[] {
  const groups = new Map<string, { reason: string; count: number; examples: string[] }>();
  for (const { reason, url } of entries) {
    const item = groups.get(reason) ?? { reason, count: 0, examples: [] };
    item.count++;
    if (url && item.examples.length < 3) {
      const parsed = URL.parse(url);
      if (parsed && ['https:', 'http:', 'ws:', 'wss:'].includes(parsed.protocol)) {
        const path = (parsed.origin + parsed.pathname).slice(0, 180);
        if (!item.examples.includes(path)) item.examples.push(path);
      }
    }
    groups.set(reason, item);
  }
  return [...groups.values()].sort((a,b) => b.count - a.count);
}

export function captureFailures(summary: IntegritySummary): FailureGroup[] {
  return group((summary.runtimeFailures ?? []).map(({url,reason}) => ({ url,
    reason: /^(HTTP \d{3}|net::ERR_[A-Z_]+|empty response body|Response body unavailable|Multiple response bodies share one replay key|Panel \d+ screenshot timeout)$/.test(reason)
      ? reason : 'Other capture failure',
  })));
}

function* replayEntries(results: readonly VerificationViewportResult[]) {
  for (const result of results) for (const attempt of result.attempts) for (const message of attempt.failures) {
    const request = /^(HTTP \d{3}|Blocked|csp|net::ERR_[A-Z_]+) (\S+)/.exec(message);
    if (request) yield { reason: request[1]!, url: request[2] };
    else if (message === 'Repeated navigation') yield { reason: message };
    else if (/screenshot:? timeout/i.test(message)) yield { reason: 'Screenshot timeout' };
    else if (/Content Security Policy/i.test(message)) yield { reason: 'CSP console message' };
    else if (message.startsWith('Accessibility tree changed')) yield { reason: 'Accessibility change' };
    else if (/\(shift |^Missing |^Unexpected /.test(message)) yield { reason: 'Missing or changed element' };
    else yield { reason: 'Other replay failure' };
  }
}

export function replayFailures(results: readonly VerificationViewportResult[]): FailureGroup[] {
  return group(replayEntries(results));
}
