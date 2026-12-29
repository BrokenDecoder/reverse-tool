import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { extractRoutesFromSitemap, extractUrlsFromCss, extractUrlsFromHtml, extractUrlsFromJs, parseRobotsSitemaps } from '../src/discover.ts';

describe('AST-based static asset & bundler discovery', () => {
  it('extracts HTML assets, importmap, srcset, Next.js build manifest, and same-origin routes', () => {
    const html = `<!doctype html>
    <html>
      <head>
        <link rel="stylesheet" href="/styles/main.css" />
        <link rel="modulepreload" href="/assets/vendor.js" />
        <meta property="og:image" content="/og.png" />
        <script type="importmap">{"imports":{"app":"/esm/app.mjs"}}</script>
        <script id="__NEXT_DATA__" type="application/json">{"buildId":"abc123"}</script>
      </head>
      <body>
        <img src="/hero.webp" srcset="/hero-1x.webp 1x, /hero-2x.webp 2x" />
        <video poster="/poster.jpg" src="/intro.mp4"></video>
        <a href="/pricing">Pricing</a>
        <a href="https://external.example.org/out">External</a>
        <div style="background-image:url('/bg.svg')"></div>
      </body>
    </html>`;

    const res = extractUrlsFromHtml(html, 'https://site.test/');
    assert.ok(res.urls.includes('https://site.test/styles/main.css'));
    assert.ok(res.urls.includes('https://site.test/assets/vendor.js'));
    assert.ok(res.urls.includes('https://site.test/og.png'));
    assert.ok(res.urls.includes('https://site.test/esm/app.mjs'));
    assert.ok(res.urls.includes('https://site.test/_next/static/abc123/_buildManifest.js'));
    assert.ok(res.urls.includes('https://site.test/_next/static/abc123/_ssgManifest.js'));
    assert.ok(res.urls.includes('https://site.test/hero-2x.webp'));
    assert.ok(res.urls.includes('https://site.test/poster.jpg'));
    assert.ok(res.urls.includes('https://site.test/bg.svg'));
    assert.deepEqual(res.sameOriginRoutes, ['https://site.test/pricing']);
    assert.equal(res.buildId, 'abc123');
  });

  it('extracts CSS url(), @import, and @font-face declarations', () => {
    const css = `
      @import "/css/reset.css";
      @font-face { font-family: Inter; src: url("../fonts/inter.woff2") format("woff2"); }
      .hero { background: url('/images/hero.png'); }
    `;
    const urls = extractUrlsFromCss(css, 'https://site.test/css/app.css');
    assert.ok(urls.includes('https://site.test/css/reset.css'));
    assert.ok(urls.includes('https://site.test/fonts/inter.woff2'));
    assert.ok(urls.includes('https://site.test/images/hero.png'));
  });

  it('extracts ESM imports, Vite __vite__mapDeps, Webpack chunk map, RSC Flight, Worker, and sourceMappingURL', () => {
    const js = `
      import { x } from "./dep.js";
      const lazy = () => import("./lazy-chunk.js");
      const w = new Worker("./worker.js");
      const wasmUrl = new URL("./engine.wasm", import.meta.url);
      const __vite__mapDeps = (i) => i.map(x => ["./assets/a.js", "./assets/b.css"][x]);
      __webpack_require__.p = "/static/";
      __webpack_require__.u = (id) => ({ 10: "abcd", 20: "efgh" })[id] + ".chunk.js";
      self.__next_f.push([1, "1:\\"/_next/static/chunks/app-page.js\\""]);
      //# sourceMappingURL=main.js.map
    `;
    const res = extractUrlsFromJs(js, 'https://site.test/assets/main.js');
    assert.ok(res.urls.includes('https://site.test/assets/dep.js'));
    assert.ok(res.urls.includes('https://site.test/assets/lazy-chunk.js'));
    assert.ok(res.urls.includes('https://site.test/assets/worker.js'));
    assert.ok(res.urls.includes('https://site.test/assets/engine.wasm'));
    assert.ok(res.urls.includes('https://site.test/assets/assets/a.js'));
    assert.ok(res.urls.includes('https://site.test/assets/assets/b.css'));
    assert.ok(res.urls.includes('https://site.test/static/10.abcd.chunk.js'));
    assert.ok(res.urls.includes('https://site.test/static/20.efgh.chunk.js'));
    assert.ok(res.urls.includes('https://site.test/_next/static/chunks/app-page.js'));
    assert.equal(res.sourceMapUrl, 'https://site.test/assets/main.js.map');
  });

  it('parses robots.txt Sitemap directives and same-origin sitemap XML routes', () => {
    const robots = `User-agent: *\nDisallow: /admin\nSitemap: https://site.test/sitemap-index.xml\nSitemap: https://other.test/external.xml\n`;
    assert.deepEqual(parseRobotsSitemaps(robots, 'https://site.test'), ['https://site.test/sitemap-index.xml']);

    const indexXml = `<?xml version="1.0"?><sitemapindex>
      <sitemap><loc>https://site.test/sitemap-pages.xml</loc></sitemap>
      <sitemap><loc>https://evil.test/sitemap.xml</loc></sitemap>
    </sitemapindex>`;
    const idxRes = extractRoutesFromSitemap(indexXml, 'https://site.test');
    assert.deepEqual(idxRes.nestedSitemaps, ['https://site.test/sitemap-pages.xml']);
    assert.deepEqual(idxRes.routes, []);

    const urlsetXml = `<?xml version="1.0"?><urlset>
      <url><loc>https://site.test/pricing</loc></url>
      <url><loc>https://site.test/docs?a=1&amp;b=2</loc></url>
      <url><loc>https://site.test/file.pdf</loc></url>
      <url><loc>https://other.test/skip</loc></url>
    </urlset>`;
    const urlRes = extractRoutesFromSitemap(urlsetXml, 'https://site.test');
    assert.deepEqual(urlRes.routes, ['https://site.test/pricing', 'https://site.test/docs?a=1&b=2']);
  });
});
