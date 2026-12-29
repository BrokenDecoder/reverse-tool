import type { Page } from 'playwright';
import type { MotionRecord } from '../templates/react/motion.ts';

export interface MotionEvidence {
  animations: MotionRecord[];
  skipped: number;
  truncated: boolean;
}

const limits = { scanned: 512, records: 64, frames: 80, depth: 32, siblings: 4096, chars: 256_000 };
const properties = new Set(`opacity transform transformOrigin translate scale rotate perspective perspectiveOrigin
  color backgroundColor borderColor borderTopColor borderRightColor borderBottomColor borderLeftColor
  borderRadius boxShadow textShadow filter backdropFilter clipPath fill stroke fillOpacity strokeOpacity
  strokeDasharray strokeDashoffset strokeWidth width height maxWidth maxHeight minWidth minHeight
  top right bottom left marginTop marginRight marginBottom marginLeft paddingTop paddingRight paddingBottom
  paddingLeft fontSize fontWeight lineHeight letterSpacing visibility backgroundPosition backgroundSize`.split(/\s+/));
const functions = new Set(`translate translatex translatey translatez translate3d scale scalex scaley scalez scale3d
  rotate rotatex rotatey rotatez rotate3d skew skewx skewy perspective matrix matrix3d rgb rgba hsl hsla hwb
  lab lch oklab oklch color color-mix calc min max clamp blur brightness contrast drop-shadow grayscale hue-rotate
  invert opacity saturate sepia inset circle ellipse polygon`.split(/\s+/));

// Emit only bounded primitive data. Validate it again when importing an editable capture.
export async function captureMotion(page: Page): Promise<MotionEvidence> {
  const raw = await page.evaluate(limit => {
    const animations: unknown[] = [];
    const all = document.getAnimations();
    let skipped = 0, truncated = all.length > limit.scanned, remaining = limit.chars;
    for (const animation of all.slice(0, limit.scanned)) {
      if ((typeof CSSAnimation !== 'undefined' && animation instanceof CSSAnimation) ||
          (typeof CSSTransition !== 'undefined' && animation instanceof CSSTransition)) continue;
      if (animations.length >= limit.records) { truncated = true; break; }
      try {
        const effect = animation.effect;
        if (!(effect instanceof KeyframeEffect) || effect.pseudoElement || animation.timeline !== document.timeline ||
            !effect.target || !document.body.contains(effect.target)) { skipped++; continue; }
        const el = effect.target;
        let target;
        if (el.id) {
          if (el.id.length > 128 || document.querySelectorAll(`#${CSS.escape(el.id)}`).length !== 1) {
            skipped++; continue;
          }
          target = { id: el.id, tag: el.localName };
        } else {
          const path = [];
          let node: Element = el;
          while (node !== document.body && path.length < limit.depth) {
            const parent = node.parentElement;
            if (!parent || parent.childElementCount > limit.siblings || node.id.length > 128) break;
            const tag = node.localName;
            const peers = Array.from(parent.children).filter(child => child.localName === tag);
            path.unshift({ tag, id: node.id, index: peers.indexOf(node), count: peers.length });
            node = parent;
          }
          if (node !== document.body || !path.length) { skipped++; continue; }
          target = { path };
        }
        const timing = effect.getTiming();
        const frames = effect.getKeyframes();
        if (frames.length > limit.frames || frames.some(frame => Object.keys(frame).length > 20 ||
          Object.values(frame).some(value => typeof value === 'string' && value.length > 512))) {
          skipped++; continue;
        }
        const record = {
          target, playbackRate: animation.playbackRate, playState: animation.playState, currentTime: animation.currentTime,
          timing: { ...timing, composite: effect.composite, iterations: timing.iterations === Infinity ? 'infinite' : timing.iterations },
          keyframes: frames.map(({computedOffset, ...frame}) => ({ ...frame, offset: computedOffset })),
        };
        remaining -= JSON.stringify(record).length;
        if (remaining < 0) { truncated = true; break; }
        animations.push(record);
      } catch { skipped++; }
    }
    return { animations, skipped, truncated };
  }, limits);
  return validate(raw);
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function number(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}
function member<T extends string>(value: unknown, ...choices: T[]): value is T {
  return choices.some(choice => choice === value);
}
function tagName(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-zA-Z0-9]{0,40}$/.test(value) &&
    !/^(?:script|style|noscript|link|base|meta|template|object|embed|iframe|frame|portal|canvas|audio|video|foreignObject)$/.test(value);
}
function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value);
}
function readTarget(input: unknown): MotionRecord['target'] | undefined {
  if (!object(input)) return;
  if ('id' in input) {
    if (validId(input.id) && tagName(input.tag)) return { id: input.id, tag: input.tag };
    return;
  }
  if (!Array.isArray(input.path) || !input.path.length || input.path.length > limits.depth) return;
  const path = [];
  for (const step of input.path) {
    if (!object(step)) return;
    const { tag, id, index, count } = step;
    if (!tagName(tag) || !(id === '' || validId(id)) || !number(count, 1, limits.siblings) ||
        !number(index, 0, count - 1) || !Number.isInteger(count) || !Number.isInteger(index)) return;
    path.push({tag, id, index, count});
  }
  if (!path.at(-1)?.id) return { path };
}

function easing(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 512 &&
    /^(?:linear|ease(?:-in-out|-in|-out)?|step-(?:start|end)|(?:cubic-bezier|linear)\([0-9eE+.,% -]+\)|steps\(\d+(?:, *(?:jump-)?(?:start|end|none|both))?\))$/.test(value);
}
function cssValue(value: unknown): value is string {
  // No quotes, escapes, comments, variable substitution or resource functions.
  if (typeof value !== 'string' || !value.length || value.length > 512 || !/^[a-zA-Z0-9#%.,() +/\-]+$/.test(value)) return false;
  for (const match of value.toLowerCase().matchAll(/([a-z][a-z0-9-]*) *\(/g)) {
    if (!functions.has(match[1]!)) return false;
  }
  return true;
}

function readRecord(input: unknown): MotionRecord | undefined {
  if (!object(input) || !object(input.timing)) return;
  const target = readTarget(input.target);
  const { playbackRate, currentTime, playState } = input;
  const { delay, endDelay, duration, iterations, iterationStart, fill, direction, composite, easing: curve } = input.timing;
  const day = 86_400_000;
  if (!target || !number(playbackRate, -1000, 1000) || !number(currentTime, -day * 365, day * 365) ||
      !member(playState, 'running', 'paused', 'finished') || !number(delay, -day, day) || !number(endDelay, -day, day) ||
      !number(duration, 0, day) || !number(iterationStart, 0, 1e6) || !(iterations === 'infinite' || number(iterations, 0, 1e6)) ||
      !member(fill, 'none', 'auto', 'both', 'backwards', 'forwards') || !member(direction, 'normal', 'reverse', 'alternate', 'alternate-reverse') ||
      !member(composite, 'replace', 'add', 'accumulate') || !easing(curve)) return;

  if (!Array.isArray(input.keyframes) || !input.keyframes.length || input.keyframes.length > limits.frames) return;
  const keyframes: Keyframe[] = [];
  let previous = 0, styled = false;
  for (const raw of input.keyframes) {
    if (!object(raw)) return;
    const { offset, easing: ease, composite: mode } = raw;
    if (!number(offset, previous, 1) || !easing(ease) || !member(mode, 'auto', 'replace', 'add', 'accumulate')) return;
    previous = offset;
    const frame: Keyframe = { offset, easing: ease, composite: mode };
    let count = 0;
    for (const key in raw) {
      if (!Object.hasOwn(raw, key) || key === 'offset' || key === 'easing' || key === 'composite') continue;
      const value = raw[key];
      if (++count > 16 || !properties.has(key) || !cssValue(value)) return;
      frame[key] = value;
      styled = true;
    }
    keyframes.push(frame);
  }
  if (!styled) return;
  return { target, keyframes, playbackRate, currentTime, playState,
    timing: { delay, endDelay, duration, iterations, iterationStart, fill, direction, composite, easing: curve } };
}

function validate(raw: unknown): MotionEvidence {
  const animations: MotionRecord[] = [];
  if (!object(raw) || !Array.isArray(raw.animations)) return { animations, skipped: raw == null ? 0 : 1, truncated: false };
  let skipped = number(raw.skipped, 0, limits.scanned) && Number.isInteger(raw.skipped) ? raw.skipped : 0;
  let truncated = raw.truncated === true || raw.animations.length > limits.records;
  let remaining = limits.chars;
  for (const item of raw.animations.slice(0, limits.records)) {
    const record = readRecord(item);
    if (!record) { skipped++; continue; }
    remaining -= JSON.stringify(record).length;
    if (remaining < 0) { truncated = true; break; }
    animations.push(record);
  }
  return { animations, skipped, truncated };
}

export function prepareMotion(raw: unknown): { animations: MotionRecord[]; warnings: string[] } {
  const { animations, skipped, truncated } = validate(raw);
  const warnings: string[] = [];
  if (skipped) warnings.push(`Skipped ${skipped} unsupported or invalid Web Animations API effects.`);
  if (truncated) warnings.push('Web Animations API evidence exceeded the capture limit.');
  return { animations, warnings };
}
