import { parse, parseFragment, type DefaultTreeAdapterTypes as Tree } from 'parse5';
import { format } from 'prettier';
import type { EmbeddedEvidence } from './embedded.ts';
import { attributes, supported } from './reconstruct-attributes.ts';
import { createControls } from './reconstruct-controls.ts';
import type { Resources } from './reconstruct-resources.ts';
import type { Presentation } from './presentation.ts';
import { normalizeUrl } from './utils.ts';

type Element = Tree.Element;
type Embedded = EmbeddedEvidence['roots'][number];
const quote = (value: string) => JSON.stringify(value);
const omit = new Set('script style noscript link base meta template object embed iframe frame portal canvas audio video foreignObject'.split(' '));
const regions = new Map(Object.entries({ header: 'Header', nav: 'Navigation', main: 'Main', section: 'Section',
  article: 'Article', footer: 'Footer', aside: 'Sidebar', form: 'Form', dialog: 'Dialog' }));
const custom = /^[a-z][a-z0-9]*-[a-z0-9-]+$/;
const shadowHost = /^(article|aside|blockquote|div|footer|h[1-6]|header|main|nav|p|section|span)$/;
const attr = (el: Element, key: string) => el.attrs.find(a => a.name === key)?.value;
function text(el: Element) {
  return el.childNodes.map(n => n.nodeName === '#text' && 'value' in n ? n.value : '').join('');
}

function elements(node: Tree.ParentNode): Element[] {
  const result: Element[] = [];
  const stack = [...node.childNodes].reverse();
  while (stack.length) {
    const child = stack.pop()!;
    if (!('tagName' in child)) continue;
    result.push(child);
    for (let i = child.childNodes.length - 1; i >= 0; i--) stack.push(child.childNodes[i]!);
  }
  return result;
}

// Imports are part of the component identity so identical landmarks can be shared.
export class Components {
  readonly files = new Map<string, string>();
  readonly data = new Map<string, string>();
  readonly framePaths = new Set<string>();
  private readonly names = new Map<string, string>();

  add(label: string, jsx: string, imports: Set<string>, panels: boolean, mocks: boolean) {
    const code = [...imports].map(name => {
      const path = name === 'Host' || name === 'Frame' ? '../embedded' : `./${name}`;
      return `import { ${name} } from '${path}';`;
    }).join('\n') + (panels ? `\nimport { usePanels } from '../controls';` : '') +
      (mocks ? `\nimport data from '../mocks/data.json';` : '');
    const key = `${label}\n${code}\n${jsx}`;
    const existing = this.names.get(key);
    if (existing) return existing;
    let name = label;
    for (let i = 2; this.files.has(name); i++) name = label + i;
    this.names.set(key, name);
    this.files.set(name, `${code}\nexport function ${name}() { ${panels ? 'const panels = usePanels();' : ''} return (${jsx}); }`);
    return name;
  }
}

export function pretty(code: string) {
  return format(code, { parser: 'typescript', singleQuote: true, printWidth: 100 });
}

interface PageInput {
  source: string;
  url: string;
  paths: readonly string[];
  resources: Resources;
  components: Components;
  bindings: Map<string, string | null>;
  hoverLabels: Set<string>;
  embedded?: EmbeddedEvidence;
  presentation?: Presentation;
}

function locate(root: Tree.ParentNode, record: Embedded) {
  if (!record.hostPath?.length || record.hostPath.length > 250 || record.truncated) return;
  let el: Element | undefined;
  for (const index of record.hostPath) {
    el = root.childNodes.filter((n): n is Element => 'tagName' in n)[index];
    if (!el) return;
    root = el;
  }
  if (!el || el.tagName !== record.host || (attr(el, 'id') ?? '') !== record.hostId ||
      el.namespaceURI !== 'http://www.w3.org/1999/xhtml') return;
  if (record.kind === 'frame' && record.host === 'iframe') {
    if (['about:srcdoc', 'about:blank'].includes(record.path)) return el;
    const path = URL.parse(record.path, 'https://local.invalid');
    if (path?.origin === 'https://local.invalid' && !record.path.startsWith('//') &&
        record.path === path.pathname + path.search + path.hash) return el;
  }
  if (record.kind === 'shadow' && (custom.test(record.host) || shadowHost.test(record.host))) return el;
}

interface Compiled {
  Page: string; css: string; title: string; html: Record<string, string>; body: Record<string, string>;
}

export async function compilePage(input: PageInput) {
  const { embedded, resources } = input;
  if (input.presentation?.truncated) resources.warnings.add('Some runtime styles or temporary images could not be captured.');
  for (const image of input.presentation?.images ?? []) resources.bindImage(image.url, image.hash);
  if (embedded?.inaccessibleFrames || embedded?.omittedRoots) resources.warnings.add('Some embedded documents were inaccessible or over budget.');
  return compileRoot(input, 0);
}

async function compileRoot(input: PageInput, index: number): Promise<Compiled> {
  const { source, url, paths, resources, components, bindings, hoverLabels, embedded } = input;
  const record = embedded?.roots[index - 1];
  const shadow = record?.kind === 'shadow';
  const fragment = shadow ? parseFragment(record.html) : undefined;
  const tree = fragment ?? parse(record?.html ?? source);
  const nodes = elements(tree);
  const find = (name: string) => nodes.find(el => el.tagName === name);
  const html = find('html'), body = find('body'), title = find('title'), baseTag = find('base');
  const container = fragment ?? body;
  if (!container || (!shadow && !html)) throw new Error('Expected a rendered HTML document');
  const base = normalizeUrl(record?.base || (baseTag && attr(baseTag, 'href')) || '', url) ?? url;
  const css: string[] = [];
  const runtime = index === 0 ? input.presentation?.sheets ?? [] : [];
  const styles = new Map(runtime.map(sheet => [sheet.index, sheet]));
  let styleIndex = 0;
  const controlProps = createControls(nodes, index ? new Set() : hoverLabels);
  for (const el of nodes) {
    const live = el.tagName === 'style' && styles.get(styleIndex++);
    if (live) {
      if (live.css) css.push(await resources.styleBlock(Buffer.from(live.css), base, live.media));
      continue;
    }
    const sheet = el.tagName === 'link' && attr(el, 'rel')?.toLowerCase().split(/\s+/).includes('stylesheet');
    if ((el.tagName === 'style' || sheet) && attr(el, 'disabled') === undefined) {
      const href = sheet && normalizeUrl(attr(el, 'href') ?? '', base);
      const media = attr(el, 'media');
      css.push(href ? await resources.stylesheet(href, media) : await resources.styleBlock(Buffer.from(text(el)), base, media));
    }
  }
  for (const sheet of runtime) if (sheet.index === -1) {
    css.push(await resources.styleBlock(Buffer.from(sheet.css), base, sheet.media));
  }
  for (const rules of record?.adopted ?? []) css.push(await resources.styleBlock(Buffer.from(rules), base));

  const nested = new Map<Element, { content: Compiled; path: string }>();
  for (const [i, child] of (embedded?.roots ?? []).entries()) {
    if (child.parent !== index || i < index || i >= 32) continue;
    const host = locate(tree, child);
    if (!host || nested.has(host)) {
      resources.warnings.add('Skipped an incomplete or unmatched embedded host. Recapture to refresh host addresses.');
      continue;
    }
    nested.set(host, { content: await compileRoot(input, i + 1), path: child.path });
    if (child.kind === 'frame' && child.path.startsWith('/')) components.framePaths.add(child.path.split('#')[0]!);
  }

  function rootAttributes(el?: Element) {
    return Object.fromEntries((el?.attrs ?? []).filter(a => /^(?:class|id|dir|lang|style|data-theme|data-mode)$/.test(a.name) ||
      a.name === 'data-density' && /^[\w-]{1,32}$/.test(a.value))
      .map(a => [a.name, a.name === 'style' ? resources.css(Buffer.from(a.value), base, true) : a.value]));
  }

  function component(root: Element | Tree.DocumentFragment, name: string, depth = 0): string {
    const imports = new Set<string>();
    let controls = false, usesMock = false;
    function render(node: Tree.ChildNode, level: number): string {
      if (level > 250) throw new Error('DOM exceeds the supported nesting depth');
      if ('value' in node && node.nodeName === '#text') {
        const key = bindings.get(node.value);
        if (!key) {
          if (!node.value || /^[^\s<>{}&][^\r\n\t<>{}&]*$/u.test(node.value) && !/\s$|  /.test(node.value)) return node.value;
          return `{${quote(node.value)}}`;
        }
        components.data.set(key, node.value);
        usesMock = true;
        return `{data[${quote(key)}]}`;
      }
      if (!('tagName' in node)) return '';
      const tag = node.tagName;
      const inner = nested.get(node);
      if (omit.has(tag) && !inner) {
        if (/^(iframe|canvas|video|audio|object|embed|foreignObject)$/.test(tag)) resources.warnings.add(`Omitted ${tag} content.`);
        return '';
      }
      const region = regions.get(tag);
      if (region && node !== root) {
        const child = component(node, region, level);
        imports.add(child);
        return `<${child} />`;
      }
      const children = tag === 'textarea' || tag === 'iframe' ? '' : node.childNodes.map(n => render(n, level + 1)).join('');
      const wrapper = inner || (custom.test(tag) && node.namespaceURI === 'http://www.w3.org/1999/xhtml');
      if (!supported.has(tag) && !wrapper) {
        resources.warnings.add('Unsupported element wrappers were removed.');
        return children;
      }
      const { props, skip, usesPanels } = controlProps(node);
      controls ||= usesPanels;
      let name = tag;
      if (wrapper) {
        name = tag === 'iframe' ? 'Frame' : 'Host';
        imports.add(name);
        skip.add('style');
        const inline = attr(node, 'style');
        if (inline) props.push(`inline={${quote(resources.css(Buffer.from(inline), base, true))}}`);
        if (name === 'Host') props.push(`tag={${quote(tag)}}`);
        else {
          props.push(`path={${quote(inner!.path)}}`);
          for (const key of ['width', 'height']) if (attr(node, key)) props.push(`${key}={${quote(attr(node, key)!)}}`);
        }
        if (inner) {
          const { Page, ...meta } = inner.content;
          imports.add(Page);
          props.push(`content={{Page: ${Page}, ...${JSON.stringify(meta)}}}`);
        }
      }
      props.push(...attributes(node, { base, url, paths, resources, skip }));
      const start = `<${name} ${props.join(' ')}`;
      return children ? `${start}>${children}</${name}>` : `${start} />`;
    }
    const jsx = root === body || !('tagName' in root) ? `<>${root.childNodes.map(n => render(n, depth + 1)).join('')}</>` : render(root, depth);
    return components.add(name, jsx, imports, controls, usesMock);
  }

  const Page = component(container, shadow ? 'ShadowContent' : record ? 'FrameContent' : 'Page');
  return { Page, css: css.join('\n'), title: title ? text(title) : '', html: rootAttributes(html), body: rootAttributes(body) };
}
