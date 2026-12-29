import type { BrowserContextOptions, Page } from 'playwright';
import type { ViewportSpec } from './types.ts';

export async function captureResponsiveEvidence(page: Page) {
  return page.evaluate(() => {
    const conditions = new Set<string>();
    const unreadable: string[] = [];
    const pending: CSSRuleList[] = [];
    const sheets = new Set([...document.styleSheets, ...document.adoptedStyleSheets]);
    let remaining = 20000;
    for (const sheet of sheets) {
      if (sheet.media.mediaText) conditions.add(sheet.media.mediaText);
      try { pending.push(sheet.cssRules); }
      catch { unreadable.push(sheet.href ?? 'inline'); }
      while (pending.length && remaining > 0) {
        for (const rule of Array.from(pending.pop()!)) {
          if (remaining <= 0) break;
          remaining--;
          if (rule instanceof CSSImportRule) {
            if (rule.styleSheet) sheets.add(rule.styleSheet);
            if (rule.media.mediaText) conditions.add(rule.media.mediaText);
          }
          if (rule instanceof CSSMediaRule) conditions.add(rule.conditionText);
          if (rule instanceof CSSGroupingRule || rule instanceof CSSStyleRule) pending.push(rule.cssRules);
        }
      }
    }
    const media = Object.fromEntries(Array.from(conditions, condition => [condition, matchMedia(condition).matches]));
    const active = document.getAnimations();
    const animations = active.slice(0, 60).flatMap(animation => {
      const effect = animation.effect;
      if (!(effect instanceof KeyframeEffect)) return [];
      const timing = effect.getTiming();
      const frames = effect.getKeyframes();
      return [{
        target: effect.target?.id ? '#' + effect.target.id : effect.target?.localName,
        name: animation instanceof CSSAnimation ? animation.animationName : animation instanceof CSSTransition ? animation.transitionProperty : animation.id,
        playState: animation.playState, playbackRate: animation.playbackRate,
        timing: { ...timing, iterations: timing.iterations === Infinity ? 'infinite' : timing.iterations },
        keyframes: frames.slice(0, 40), truncated: frames.length > 40,
      }];
    });
    return { media, unreadable, ruleLimitReached: !remaining, animations, animationLimitReached: active.length > 60 };
  });
}

export type ResponsiveEvidence = Awaited<ReturnType<typeof captureResponsiveEvidence>>;

export function interactionFiles(pack: { interactions: string; interactionsByViewport?: Readonly<Record<string, string>> }): string[] {
  return [...new Set([pack.interactions, ...Object.values(pack.interactionsByViewport ?? {})])];
}

const properties = new Set(['name', 'width', 'height', 'deviceScaleFactor', 'hasTouch', 'isMobile', 'locale', 'colorScheme', 'reducedMotion']);

export function validateProfiles(input: unknown): readonly ViewportSpec[] {
  if (!Array.isArray(input) || !input.length || input.length > 24) throw new Error('Expected 1 to 24 viewport profiles');
  const seen = new Set<string>();
  for (const [i, item] of input.entries()) {
    const fail = (field: string): never => { throw new Error(`Invalid viewport ${i + 1}: ${field}`); };
    if (!item || typeof item !== 'object' || Array.isArray(item)) fail('expected an object');
    for (const key of Object.keys(item)) if (!properties.has(key)) fail(key);
    const v = item as ViewportSpec;
    if (typeof v.name !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,47}$/i.test(v.name) || seen.has(v.name.toLowerCase())) fail('unique name');
    seen.add(v.name.toLowerCase());
    for (const field of ['width', 'height'] as const) {
      if (!Number.isSafeInteger(v[field]) || v[field] < 1 || v[field] > 8192) fail(field);
    }
    if (!Number.isFinite(v.deviceScaleFactor) || v.deviceScaleFactor < 0.5 || v.deviceScaleFactor > 4 ||
        v.width * v.height * v.deviceScaleFactor ** 2 > 20_000_000) fail('deviceScaleFactor or pixel budget');
    for (const field of ['isMobile', 'hasTouch'] as const) if (v[field] !== undefined && typeof v[field] !== 'boolean') fail(field);
    if (v.colorScheme !== undefined && !['dark', 'light', 'no-preference'].includes(v.colorScheme)) fail('colorScheme');
    if (v.reducedMotion !== undefined && !['reduce', 'no-preference'].includes(v.reducedMotion)) fail('reducedMotion');
    if (v.locale !== undefined) {
      try { if (typeof v.locale !== 'string' || Intl.getCanonicalLocales(v.locale).length !== 1) fail('locale'); }
      catch { fail('locale'); }
    }
  }
  return input;
}

export function profileContext(v: ViewportSpec): BrowserContextOptions {
  return { viewport: { width: v.width, height: v.height }, deviceScaleFactor: v.deviceScaleFactor,
    isMobile: v.isMobile, hasTouch: v.hasTouch, colorScheme: v.colorScheme, reducedMotion: v.reducedMotion,
    locale: v.locale, serviceWorkers: 'block' };
}

export async function captureSemantics(page: Page): Promise<string> {
  const tree = await page.locator('body').ariaSnapshot({ timeout: 60_000 });
  // Local replay changes the origin. Keep link destinations comparable across servers.
  return tree.split(new URL(page.url()).origin + '/').join('/');
}
