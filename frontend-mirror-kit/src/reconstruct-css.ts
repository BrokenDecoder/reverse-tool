import { randomUUID } from 'node:crypto';
import { transform, type ImportRule, type Rule } from 'lightningcss';

// Serialize each wrapper separately: Lightning CSS otherwise merges repeated
// named layers across imports and can move them ahead of intervening rules.
function wrapImport({ layer, media, supports, loc }: ImportRule, anonymous: boolean, slot: string, css: string): string {
  if (!layer && !anonymous && !media?.mediaQueries.length && !supports) return css;
  let rule: Rule = { type: 'unknown', value: { name: slot, prelude: [], loc } };
  if (layer || anonymous) rule = { type: 'layer-block', value: { ...(layer ? { name: layer } : {}), rules: [rule], loc } };
  if (media?.mediaQueries.length) rule = { type: 'media', value: { query: media, rules: [rule], loc } };
  if (supports) rule = { type: 'supports', value: { condition: supports, rules: [rule], loc } };
  const wrapper = transform({ code: Buffer.from('@import "slot";'), filename: 'wrapper.css',
    visitor: { Rule: { import: () => rule } } }).code.toString();
  return wrapper.replace(`@${slot};`, () => css);
}

export async function expandImports(css: string, load: (url: string) => Promise<string>): Promise<string> {
  const prefix = `mirror-${randomUUID()}-`;
  const imports: { rule: ImportRule; anonymous: boolean }[] = [];
  const lines = css.split('\n');
  const template = transform({ code: Buffer.from(css), filename: 'imports.css', visitor: { Rule: {
    import({ value }) {
      // Lightning CSS 1.33 represents both absent and anonymous layers as null.
      // Check only the parser-emitted import at its known location, never raw CSS.
      const line = lines[value.loc.line] ?? '';
      const anonymous = /^@import "(?:[^"\\]|\\.)*" layer(?=[ ;])/.test(line);
      imports.push({ rule: value, anonymous });
      return { type: 'unknown', value: { name: prefix + imports.length, prelude: [], loc: value.loc } };
    },
  } } }).code.toString();

  const parts: string[] = [];
  let start = 0;
  for (const match of template.matchAll(new RegExp(`@${prefix}(\\d+);`, 'g'))) {
    const { rule, anonymous } = imports[Number(match[1]) - 1]!;
    parts.push(template.slice(start, match.index), wrapImport(rule, anonymous, prefix, await load(rule.url)));
    start = match.index + match[0].length;
  }
  return parts.join('') + template.slice(start);
}

// Apply the element's media attribute only after removing/expanding top-level
// imports. A malformed attribute must never release its contents unconditionally.
export function withMedia(css: string, media?: string): string {
  if (!css.trim()) return '';
  if (!media?.trim()) return css;
  if (/[{};@]/.test(media)) throw new Error('Invalid media attribute');
  const wrapper = transform({ filename: 'media.css', code: Buffer.from(`@media ${media} { @slot; }`) }).code.toString();
  if (!wrapper.trim()) return ''; // e.g. "not all"
  if (!wrapper.startsWith('@media ') || !wrapper.includes('@slot;')) throw new Error('Invalid media query');
  return wrapper.replace('@slot;', () => css);
}
