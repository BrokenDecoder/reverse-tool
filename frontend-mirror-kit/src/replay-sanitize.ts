import { parse } from 'parse5';
import { rewriteFlightHtml } from './flight-replay.ts';

const ANALYTICS_HOSTS = [
  'google-analytics.com',
  'www.google-analytics.com',
  'googletagmanager.com',
  'www.googletagmanager.com',
  'doubleclick.net',
  'segment.io',
  'api.segment.io',
  'sentry.io',
  'browser.sentry-cdn.com',
  'posthog.com',
  'app.posthog.com',
  'clarity.ms',
  'www.clarity.ms',
  'hotjar.com',
  'static.hotjar.com',
  'mixpanel.com',
  'api-js.mixpanel.com',
];

export function isAnalyticsUrl(urlStr: string): boolean {
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    return ANALYTICS_HOSTS.some((blocked) => host === blocked || host.endsWith(`.${blocked}`));
  } catch {
    return false;
  }
}

export function buildOfflineCspHeader(): string {
  return [
    "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:",
    "img-src 'self' data: blob:",
    "font-src 'self' data: blob:",
    "style-src 'self' 'unsafe-inline'",
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:",
    "connect-src 'self'",
    "media-src 'self' data: blob:",
    "frame-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'none'",
    "worker-src 'self' blob:",
  ].join('; ');
}

export function buildOriginRewriteShim(targetOrigin: string, externalOrigins: readonly string[]): string {
  const payload = JSON.stringify({ targetOrigin, externalOrigins }).replaceAll('<', '\\u003c');
  return `<script data-mirror-shim="1">(function(){
var cfg=${payload};
function rewrite(u){
  if(typeof u!=='string') return u;
  try{
    var p=new URL(u,location.href);
    if(p.origin===cfg.targetOrigin) return (p.pathname.startsWith('//')?'/.':'')+p.pathname+p.search+p.hash;
    if(cfg.externalOrigins.indexOf(p.origin)!==-1) return (p.protocol==='http:'?'/__ext-http/':'/__ext/')+p.host+p.pathname+p.search+p.hash;
  }catch(_){}
  return u;
}
// Setters can initiate a request before a MutationObserver gets control.
function resourceValue(key,value){
  if(value instanceof URL) value=value.href;
  if(typeof value!=='string') return value;
  if(key!=='srcset'&&key!=='imagesrcset') return rewrite(value);
  // Commas inside an image URL (including data: URLs) belong to the URL.
  return value.replace(/(?:^|(?<=,))(\\s*)([^,\\s]\\S*)/g,function(_,space,token){
    let end=token.length;
    while(token[end-1]===',') end--;
    return space+rewrite(token.slice(0,end))+token.slice(end);
  });
}
for(const [proto,keys] of [
  [HTMLImageElement.prototype,['src','srcset']], [HTMLSourceElement.prototype,['src','srcset']],
  [HTMLLinkElement.prototype,['href','imageSrcset']], [HTMLScriptElement.prototype,['src']]
]){
  const attrs=keys.map(key=>key.toLowerCase());
  for(const key of keys){
    const d=Object.getOwnPropertyDescriptor(proto,key);
    if(d&&d.configurable&&d.set) Object.defineProperty(proto,key,{
      ...d,set(value){d.set.call(this,resourceValue(key.toLowerCase(),value));}
    });
  }
  const set=proto.setAttribute;
  proto.setAttribute=function(name,value){
    const key=String(name).toLowerCase();
    return set.call(this,name,attrs.includes(key)?resourceValue(key,value):value);
  };
}
var origFetch=window.fetch;
if(typeof origFetch==='function'){
  window.fetch=function(input,init){
    if(input instanceof URL) input=input.href;
    if(typeof input==='string') return origFetch.call(this,rewrite(input),init);
    if(input instanceof Request){
      var next=rewrite(input.url);
      if(next!==input.url) return origFetch.call(this,new Request(next,input),init);
    }
    return origFetch.call(this,input,init);
  };
}
var origOpen=XMLHttpRequest.prototype.open;
XMLHttpRequest.prototype.open=function(method,url){
  var args=Array.prototype.slice.call(arguments);
  args[1]=rewrite(typeof url==='string'?url:String(url));
  return origOpen.apply(this,args);
};
})();</script>`;
}

export interface SanitizeHtmlOptions {
  readonly targetOrigin: string;
  readonly externalOrigins: readonly string[];
  readonly injectShim?: boolean;
}

export function externalPrefix(url: URL): string {
  return (url.protocol === 'http:' ? '/__ext-http/' : '/__ext/') + url.host;
}

function localizeBase(html: string, options: SanitizeHtmlOptions): string {
  if (!/<base\b/i.test(html)) return html;
  // Only the first base with an href counts. Patch just that attribute so inline
  // scripts, text, whitespace and the rest of the document stay intact.
  const doc = parse(html, { sourceCodeLocationInfo: true });
  const pending = [...doc.childNodes].reverse();
  while (pending.length) {
    const node = pending.pop()!;
    if (!('tagName' in node)) continue;
    if (node.tagName !== 'base') {
      for (let i = node.childNodes.length - 1; i >= 0; i--) pending.push(node.childNodes[i]!);
      continue;
    }
    const href = node.attrs.find(a => a.name === 'href');
    const location = node.sourceCodeLocation?.attrs?.href;
    if (!href || !location) continue;
    const raw = href.value.trim();
    if (!/^(?:[a-z][\w+.-]*:|[\\/]{2})/i.test(raw)) return html;
    let local = '/';
    try {
      const url = new URL(raw, options.targetOrigin);
      const path = url.pathname + url.search + url.hash;
      if (url.origin === options.targetOrigin) local = path.startsWith('//') ? '/.' + path : path;
      else if (options.externalOrigins.includes(url.origin)) local = externalPrefix(url) + path;
    } catch { /* Unknown or malformed bases resolve to the replay root. */ }
    const escaped = local.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
    return html.slice(0, location.startOffset) + `href="${escaped}"` + html.slice(location.endOffset);
  }
  return html;
}

function stripRemoteAttributes(out: string): string {
  // Strip CSP meta tags pinning remote origins
  out = out.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?Content-Security-Policy["']?[^>]*>/gi, '');

  // Strip SRI integrity attributes so rewritten/proxied scripts & styles execute locally
  out = out.replace(/\s+integrity\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');

  // Normalize crossorigin attributes so local proxied fonts/ESM never fail CORS checks
  out = out.replace(/\s+crossorigin(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/gi, '');

  return out;
}

export function sanitizeHtmlForReplay(html: string, options: SanitizeHtmlOptions): string {
  const localize = (text: string) => rewriteOrigins(text, options.targetOrigin, options.externalOrigins);
  let out = rewriteFlightHtml(localizeBase(html, options), localize, text => localize(stripRemoteAttributes(text)));

  if (options.injectShim !== false) {
    const shim = buildOriginRewriteShim(options.targetOrigin, options.externalOrigins);
    if (/<head\b[^>]*>/i.test(out)) {
      out = out.replace(/<head\b[^>]*>/i, (match) => `${match}${shim}`);
    } else if (/<html\b[^>]*>/i.test(out)) {
      out = out.replace(/<html\b[^>]*>/i, match => `${match}<head>${shim}</head>`);
    } else {
      const doctype = out.match(/^\s*<!doctype[^>]*>/i)?.[0] ?? '';
      out = `${doctype}${shim}${out.slice(doctype.length)}`;
    }
  }
  return out;
}

function rewriteOrigins(text: string, targetOrigin: string, externalOrigins: readonly string[]): string {
  const prefixes = new Map([[targetOrigin, '']]);
  for (const origin of externalOrigins) {
    try {
      if (origin !== targetOrigin) prefixes.set(origin, externalPrefix(new URL(origin)));
    } catch {
      // Skip malformed origin
    }
  }
  // Match the entire authority. A bare origin means the root, even when the
  // current document has a different base. Keep doubled slashes path-relative.
  return text.replace(/https?:\/\/[^/?#\s"'`<>\\)]+/gi, (origin: string, offset: number) => {
    const prefix = prefixes.get(origin.toLowerCase());
    if (prefix === undefined) return origin;
    const end = offset + origin.length;
    if (text[end] !== '/') return prefix + '/';
    return !prefix && text[end + 1] === '/' ? '/.' : prefix;
  });
}

export const rewriteCssOrigins = rewriteOrigins;
