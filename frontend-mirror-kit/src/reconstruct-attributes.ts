import type { DefaultTreeAdapterTypes as Tree } from 'parse5';
import type { Resources } from './reconstruct-resources.ts';

interface Options {
  base: string;
  url: string;
  paths: readonly string[];
  resources: Resources;
  skip: Set<string>;
}

const words = (text: string) => new Set(text.split(/\s+/));
export const supported: Set<string> = words(`a abbr address article aside b bdi bdo blockquote br button caption cite code col colgroup
  data dd del details dfn dialog div dl dt em fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header
  hgroup hr i img input ins kbd label legend li main mark menu meter nav ol optgroup option output p picture
  pre progress q rp rt ruby s samp section select slot small source span strong sub summary sup table tbody td textarea
  tfoot th thead time tr u ul var wbr svg circle clipPath defs desc ellipse g image line linearGradient marker mask path
  pattern polygon polyline radialGradient rect stop symbol text textPath title tspan use`);

const common = words(`id title lang role aria-label aria-controls aria-describedby aria-labelledby aria-details
  aria-owns aria-roledescription aria-valuetext`);
const aria = words(`activedescendant atomic autocomplete braillelabel brailleroledescription busy checked colcount
  colindex colindextext colspan current description disabled dropeffect errormessage expanded flowto grabbed haspopup
  hidden invalid keyshortcuts level live modal multiline multiselectable orientation placeholder posinset pressed
  readonly relevant required rowcount rowindex rowindextext rowspan selected setsize sort valuemax valuemin valuenow`);
const svgProps = words(`viewBox preserveAspectRatio d x y x1 x2 y1 y2 cx cy r rx ry dx dy offset points transform
  gradientUnits gradientTransform clipPathUnits opacity fx fy fr spreadMethod patternUnits patternContentUnits
  patternTransform maskUnits maskContentUnits markerWidth markerHeight markerUnits orient refX refY pathLength
  textLength lengthAdjust rotate startOffset color display visibility overflow stroke-width fill-opacity stroke-opacity
  stop-color stop-opacity stroke-dasharray stroke-dashoffset stroke-miterlimit letter-spacing word-spacing font-family
  font-size font-weight font-style text-decoration text-rendering vector-effect shape-rendering paint-order`);
const svgRefs = words('mask clip-path marker-start marker-mid marker-end');
const svgLinks = words('use image textPath linearGradient radialGradient pattern');
const inputTypes = words(`button checkbox color date datetime-local email file hidden image month number password radio
  range reset search submit tel text time url week`);
const camel = (key: string) => key.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
const isNumber = (value: string) => /^-?(?:\d+|\d*\.\d+)(?:e[+-]?\d+)?$/i.test(value) && Number.isFinite(Number(value));
const fragment = /^#[\w:.-]+$/;
const fragmentUrl = /^url\(\s*(['"]?)#[\w:.-]+\1\s*\)$/i;
const paint = /^(?:#[\da-f]{3,8}|[a-z-]+|(?:rgba?|hsla?|hwb|oklch|oklab|lab|lch)\([\d.%+,\s-]+\)|var\(--[\w-]+\))$/i;

// A URL token can contain commas (including the separator in a data URL).
// Only trailing commas or commas after descriptors end a candidate.
function srcSet(value: string, resources: Resources, base: string): string {
  const urls = /[^,\t\n\f\r ][^\t\n\f\r ]*/g;
  const result: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = urls.exec(value))) {
    let length = match[0].length;
    while (match[0][length - 1] === ',') length--;
    const src = match[0].slice(0, length);
    let size = '';
    if (src === match[0]) {
      const comma = value.indexOf(',', urls.lastIndex);
      const end = comma < 0 ? value.length : comma;
      size = value.slice(urls.lastIndex, end).trim();
      urls.lastIndex = end + 1;
      if (size) {
        const n = size.slice(0, -1);
        if (!isNumber(n) || Number(n) <= 0 || !(size.endsWith('x') || /^\d+w$/.test(size))) continue;
      }
    }
    const file = resources.local(src, base);
    if (file) result.push(size ? `${file} ${size}` : file);
  }
  return result.join(', ');
}

function svgProperty(key: string, value: string): string | undefined {
  if (svgProps.has(key)) return camel(key);
  if (svgRefs.has(key) && (fragmentUrl.test(value) || value === 'none')) return camel(key);
  if ((key === 'fill' || key === 'stroke') && (fragmentUrl.test(value) || paint.test(value))) return key;
  if (key === 'text-anchor' && /^(start|middle|end|inherit)$/.test(value)) return 'textAnchor';
  if (key === 'fill-rule' && /^(nonzero|evenodd|inherit)$/.test(value)) return 'fillRule';
  if (key === 'stroke-linecap' && /^(butt|round|square|inherit)$/.test(value)) return 'strokeLinecap';
  if (key === 'stroke-linejoin' && /^(miter|round|bevel|inherit)$/.test(value)) return 'strokeLinejoin';
  if (key === 'clip-rule') return 'clipRule';
  if (key === 'focusable' && /^(true|false|auto)$/.test(value)) return key;
}

function literal(name: string, value: string): string {
  const text = /["&<>\r\n\t\\]/.test(value) ? `{${JSON.stringify(value)}}` : `"${value}"`;
  return `${name}=${text}`;
}

function integer(name: string, value: string, min = Number.MIN_SAFE_INTEGER): string | undefined {
  const n = Number(value);
  if (/^-?\d+$/.test(value) && Number.isSafeInteger(n) && n >= min) return `${name}={${n}}`;
}

function htmlProperty(tag: string, key: string, value: string): string | undefined {
  if (key === 'hidden' || key === 'inert') return key;
  if (key === 'open' && /^(details|dialog)$/.test(tag)) return key;
  if (key === 'for' && /^(label|output)$/.test(tag)) return literal('htmlFor', value);
  if (key === 'name' && tag === 'slot' && /^[\w-]+$/.test(value)) return literal(key, value);
  if (key === 'name' && tag === 'details' && /^[\w-]{1,64}$/.test(value)) return literal(key, value);
  if (key === 'popover' && /^(auto|manual|hint|)$/i.test(value)) return literal(key, value.toLowerCase() || 'auto');
  if (tag === 'button' && key === 'popovertarget' && /^[\w:-]{1,128}$/.test(value)) return literal('popoverTarget', value);
  if (tag === 'button' && key === 'popovertargetaction' && /^(show|hide|toggle)$/i.test(value)) return literal('popoverTargetAction', value.toLowerCase());
  if (key === 'datetime' && /^(time|del|ins)$/.test(tag) && /^[\dTZWYMDPHS.:+ -]+$/i.test(value)) return literal('dateTime', value);
  if (key === 'alt' && (tag === 'img' || tag === 'input')) return literal(key, value);
  if (key === 'sizes' && /^(img|source)$/.test(tag)) return literal(key, value);
  if (key === 'width' && /^(img|source|input|td|col|table)$/.test(tag)) return literal(key, value);
  if (key === 'height' && /^(img|source|input|td)$/.test(tag)) return literal(key, value);

  switch (tag) {
    case 'source':
      if (key === 'media' || key === 'type' && /^image\/[\w.+-]+$/i.test(value)) return literal(key, value);
      return;
    case 'img':
      if (key === 'loading' && /^(lazy|eager)$/.test(value)) return literal(key, value);
      if (key === 'decoding' && /^(async|sync|auto)$/.test(value)) return literal(key, value);
      if (key === 'fetchpriority' && /^(low|high|auto)$/.test(value)) return literal('fetchPriority', value);
      return;
    case 'table':
      if (key === 'border') return integer(key, value, 0);
      if (key === 'cellpadding' && /^\d+%?$/.test(value)) return literal('cellPadding', value);
      if (key === 'cellspacing' && /^\d+%?$/.test(value)) return literal('cellSpacing', value);
      return;
    case 'col': case 'colgroup':
      if (key === 'span') return integer(key, value, 1);
      return;
    case 'td': case 'th':
      if (key === 'colspan') return integer('colSpan', value, 1);
      if (key === 'rowspan') return integer('rowSpan', value, 0);
      if (key === 'scope' || key === 'headers') return literal(key, value);
      return;
    case 'ol':
      if (key === 'type' && /^[1aAiI]$/.test(value)) return literal(key, value);
      if (key === 'reversed') return key;
      if (key === 'start') return integer(key, value);
      return;
    case 'li':
      if (key === 'value') return integer(key, value);
      return;
    case 'meter': case 'progress':
      if (isNumber(value) && (/^(value|max)$/.test(key) || tag === 'meter' && /^(min|low|high|optimum)$/.test(key))) {
        return `${key}={${Number(value)}}`;
      }
      return;
  }

  // Controls keep presentation and constraints only. Never copy names, form targets or entered state.
  if (key === 'disabled' && /^(input|textarea|select|fieldset|option|optgroup|button)$/.test(tag)) return key;
  if (key === 'required' && /^(input|textarea|select)$/.test(tag)) return key;
  if (key === 'multiple' && /^(input|select)$/.test(tag)) return key;
  if (key === 'size' && /^(input|select)$/.test(tag)) return integer(key, value, 1);
  if (tag === 'button' && key === 'type' && /^(button|reset|submit)$/.test(value)) return literal(key, value);
  if (tag === 'input') {
    if (key === 'type' && inputTypes.has(value.toLowerCase())) return literal(key, value);
    if (/^(min|max)$/.test(key) && isNumber(value)) return literal(key, value);
    if (key === 'step' && (value === 'any' || isNumber(value) && Number(value) > 0)) return literal(key, value);
  } else if (tag === 'textarea') {
    if (/^(cols|rows)$/.test(key)) return integer(key, value, 1);
    if (key === 'wrap' && /^(soft|hard|off)$/.test(value)) return literal(key, value);
  } else return;
  if (key === 'placeholder') return literal(key, value);
  if (key === 'readonly') return 'readOnly';
  if (key === 'maxlength') return integer('maxLength', value, 0);
  if (key === 'minlength') return integer('minLength', value, 0);
}

export function attributes(node: Tree.Element, { base, url, paths, resources, skip }: Options): string[] {
  const tag = node.tagName;
  const svg = node.namespaceURI === 'http://www.w3.org/2000/svg';
  const props: string[] = [];
  const set = (name: string, value: string) => props.push(literal(name, value));
  const add = (prop: string | undefined) => {
    if (prop) props.push(prop);
  };

  for (const { name: key, value, prefix } of node.attrs) {
    if (skip.has(key)) continue;
    // parse5 reports xlink:href as a second attribute named href. SVG2 prefers the unprefixed one.
    if (prefix && !(svg && prefix === 'xlink' && key === 'href' && !skip.has('xlink:href') &&
        !node.attrs.some(a => a.name === 'href' && !a.prefix))) continue;
    if (/^(input|textarea|select|option)$/.test(tag) && /^aria-(valuenow|valuetext|checked|selected)$/.test(key)) continue;
    if (common.has(key)) set(key, value);
    else if (key === 'class') set('className', value);
    else if (key === 'tabindex') add(integer('tabIndex', value));
    else if (key === 'slot' && /^[\w-]+$/.test(value)) set('slot', value);
    else if (key === 'style') {
      const style = resources.css(Buffer.from(value), base, true);
      props.push(`ref={el => { if (el) el.style.cssText = ${JSON.stringify(style)}; }}`);
    } else if (key === 'dir' || (key.startsWith('aria-') && aria.has(key.slice(5))) ||
               (/^data-(state|theme|active|mode|variant|size)$/.test(key) && /^[\w -]{0,64}$/.test(value))) {
      // ARIA values can be DOM strings even when the JSX type is numeric or a literal union.
      props.push(`{...{ ${JSON.stringify(key)}: ${JSON.stringify(value)} } as Record<string, string>}`);
    } else if (key === 'href' && tag === 'a') {
      const dest = URL.parse(value, base);
      if (dest && /^https?:$/.test(dest.protocol) && dest.origin === new URL(url).origin &&
          paths.includes(dest.pathname + dest.search) && !dest.pathname.startsWith('//')) {
        set('href', dest.pathname + dest.search + dest.hash);
      } else resources.warnings.add('Uncaptured navigation destinations were removed.');
    } else if (key === 'href' && svg && svgLinks.has(tag)) {
      if (fragment.test(value)) set('href', value);
      else if (tag === 'use' || tag === 'image') {
        const local = resources.local(value, base);
        if (local) set('href', local);
      }
    } else if (svg) {
      // React types shared tag names as their HTML counterparts.
      if (tag === 'a' || tag === 'title') continue;
      const prop = key === 'width' || key === 'height' ? key : svgProperty(key, value);
      if (prop) set(prop, value);
    } else if (key === 'src' && (tag === 'img' || tag === 'input' && node.attrs.some(a => a.name === 'type' && a.value.toLowerCase() === 'image'))) {
      const file = resources.local(value, base);
      if (file) set('src', file);
    } else if (key === 'srcset' && (tag === 'img' || tag === 'source')) {
      const local = srcSet(value, resources, base);
      if (local) set('srcSet', local);
    } else add(htmlProperty(tag, key, value));
  }
  return props;
}
