import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import type { Presentation } from './presentation.ts';
import { navigateAndSettle } from './navigation.ts';
import { profileContext } from './profiles.ts';
import type { VerificationReport, ViewportSpec } from './types.ts';
import { writeFileAtomic } from './utils.ts';

type Target = Presentation['targets'][number];
export interface RepairView {
  route: string;
  path: string;
  profile: ViewportSpec;
  css: string;
  evidence: readonly Target[];
}

const tag = /^(?:header|nav|main|section|article|footer|h1|h2)$/;
const id = /^[a-zA-Z][\w-]{0,63}$/;
const color = /^rgba?\(\d{1,3}, \d{1,3}, \d{1,3}(?:, (?:0|1|0\.\d{1,6}))?\)$/;
const padding = /^\d{1,3}(?:\.\d{1,4})?px$/;
const sides = ['padding-top', 'padding-right', 'padding-bottom', 'padding-left'];
const properties = ['background-color', 'color', ...sides];
const values = (t: Target) => [t.background, t.color, ...t.padding];

export function validTargets(evidence: unknown): Target[] {
  if (!Array.isArray(evidence)) return [];
  return evidence.slice(0, 80).filter(t => t && typeof t.tag === 'string' && tag.test(t.tag) &&
    typeof t.id === 'string' && id.test(t.id) && typeof t.background === 'string' && color.test(t.background) &&
    typeof t.color === 'string' && color.test(t.color) && Array.isArray(t.padding) && t.padding.length === 4 &&
    t.padding.every((p: unknown) => typeof p === 'string' && padding.test(p)));
}

export function proposeRules(expected: readonly Target[], actual: readonly (string[] | null)[]) {
  const rules: string[] = [];
  for (const [i, t] of expected.entries()) {
    const current = actual[i];
    if (!current) continue;
    const declarations = values(t).flatMap((value, j) => value === current[j] ? [] : [`  ${properties[j]}: ${value};`]);
    if (declarations.length) rules.push(`${t.tag}#${t.id} {\n${declarations.join('\n')}\n}`);
    if (rules.length >= 12) break;
  }
  return rules.length ? '\n/* Styles restored from verified capture evidence. */\n' + rules.join('\n') + '\n' : '';
}

export function canPromote(before: VerificationReport, after: VerificationReport) {
  if (after.overallStatus !== 'passed' || after.results.length !== before.results.length) return false;
  return before.results.every((old, i) => {
    const next = after.results[i]!;
    return old.viewport === next.viewport && old.attempts.length === next.attempts.length &&
      next.pixelMismatchRatio !== null && next.ssim !== null &&
      next.maxBoxShiftPx <= old.maxBoxShiftPx && next.pixelMismatchRatio <= (old.pixelMismatchRatio ?? 0) &&
      next.ssim >= (old.ssim ?? 1) && next.attempts.every((r, j) => {
        const prior = old.attempts[j]!;
        return r.interactionsChecked >= prior.interactionsChecked &&
          (r.interactionImages?.length ?? 0) >= (prior.interactionImages?.length ?? 0) &&
          (r.panelImages?.length ?? 0) >= (prior.panelImages?.length ?? 0) &&
          (r.scrollImages?.length ?? 0) >= (prior.scrollImages?.length ?? 0);
      });
  });
}

// One bounded proposal, applied only to a freshly generated project. Verify all
// routes with the original or stronger checks, including clean views and actions.
export async function repairGeneratedStyles(dir: string, origin: string, views: readonly RepairView[],
  baseline: VerificationReport, verify: () => Promise<VerificationReport>) {
  const report = (status: 'unneeded' | 'unavailable' | 'rejected' | 'applied', affectedViews: string[] = []) => ({ status, affectedViews });
  const failed = baseline.results.filter(v => v.status !== 'passed');
  if (baseline.overallStatus === 'passed') return { repair: report('unneeded'), verification: baseline };
  if (!failed.length || baseline.failedAssetIds?.length || baseline.captureIssues?.length ||
      failed.some(v => v.pixelMismatchRatio === null || v.externalRequestsBlocked.length || v.consoleErrors.length)) {
    return { repair: report('unavailable'), verification: baseline };
  }
  const failures = new Set(failed.map(v => v.viewport));
  const pending: { name: string; files: string[]; original: Buffer; css: string }[] = [];
  const browser = await chromium.launch({ headless: true });
  try {
    for (const v of views) {
      const name = `${v.route}:${v.profile.name}`;
      if (!failures.has(name) || !v.evidence.length) continue;
      if (pending.length === 16) break;
      const context = await browser.newContext(profileContext(v.profile));
      try {
        await context.route('**/*', r => new URL(r.request().url()).origin === origin ? r.continue() : r.abort());
        await context.routeWebSocket(/.*/, ws => ws.close());
        const page = await context.newPage();
        const { response, pendingCount } = await navigateAndSettle(page, origin + v.path, 8000);
        if (!response?.ok() || pendingCount) continue;
        const actual = await page.evaluate(({ evidence, properties }) => evidence.map(t => {
          const nodes = document.querySelectorAll(`#${t.id}`);
          const el = nodes.length === 1 && nodes[0];
          if (!el || el.localName !== t.tag || !el.getClientRects().length) return null;
          const style = getComputedStyle(el);
          return properties.map(p => style.getPropertyValue(p));
        }), { evidence: v.evidence, properties });
        const css = proposeRules(v.evidence, actual);
        if (!css) continue;
        const files = [join(dir, 'src', v.css), join(dir, 'dist', v.css)];
        pending.push({ name, files, original: await readFile(files[0]!), css });
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  if (!pending.length) return { repair: report('unavailable'), verification: baseline };
  const affected = pending.map(p => p.name);
  let keep = false;
  try {
    for (const p of pending) for (const file of p.files) await writeFileAtomic(file, Buffer.concat([p.original, Buffer.from(p.css)]));
    const candidate = await verify();
    keep = canPromote(baseline, candidate);
    if (keep) return { repair: report('applied', affected), verification: candidate };
  } finally {
    if (!keep) for (const p of pending) for (const file of p.files) await writeFileAtomic(file, p.original);
  }
  return { repair: report('rejected', affected), verification: baseline };
}
