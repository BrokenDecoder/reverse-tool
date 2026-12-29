export interface MotionRecord {
  target: { id: string; tag: string } | { path: { tag: string; id: string; index: number; count: number }[] };
  keyframes: Keyframe[];
  timing: {
    duration: number; delay: number; endDelay: number; iterationStart: number;
    iterations: number | 'infinite'; easing: string; fill: FillMode;
    direction: PlaybackDirection; composite: CompositeOperation;
  };
  playState: 'running' | 'paused' | 'finished';
  playbackRate: number;
  currentTime: number;
}

function resolveTarget(target: MotionRecord['target']): Element | undefined {
  if ('id' in target) {
    const matches = document.querySelectorAll(`#${CSS.escape(target.id)}`);
    const el = matches[0];
    if (matches.length === 1 && el?.localName === target.tag && document.body.contains(el)) return el;
    return;
  }
  // Generated JSX omits script/style nodes. Count only siblings of the same tag,
  // and abandon paths whose structure changed during reconstruction or editing.
  let el: Element = document.body;
  for (const step of target.path) {
    const peers = Array.from(el.children).filter(child => child.localName === step.tag);
    const next = peers[step.index];
    if (!next || peers.length !== step.count || next.id !== step.id) return;
    el = next;
  }
  return el;
}

export function playMotion(animations: readonly MotionRecord[]): () => void {
  if (!animations.length || typeof document === 'undefined' || !Element.prototype.animate) return () => {};
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const active: Animation[] = [];
  function cancel() {
    for (const animation of active.splice(0)) animation.cancel();
  }
  function sync() {
    cancel();
    if (reduced.matches) return;
    for (const record of animations) {
      let animation: Animation | undefined;
      try {
        const el = resolveTarget(record.target);
        if (!el) continue;
        const { iterations, ...timing } = record.timing;
        animation = el.animate(record.keyframes, {
          ...timing, iterations: iterations === 'infinite' ? Infinity : iterations,
        });
        animation.playbackRate = record.playbackRate;
        if (record.playState === 'paused') animation.pause();
        animation.currentTime = record.currentTime;
        active.push(animation);
      } catch {
        // An edited or unsupported effect must not interrupt the other tracks.
        animation?.cancel();
      }
    }
  }
  reduced.addEventListener('change', sync);
  sync();
  return () => {
    reduced.removeEventListener('change', sync);
    cancel();
  };
}
