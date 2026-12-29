# What a browser can recover

A browser receives the deployed resources selected for a particular page, device, and sequence of actions. It can render a page without ever receiving the project that produced it. This distinction determines what a capture can prove.

## Local experiment

Run `node --import tsx --test tests/e2e-delivery.test.ts` from this directory. The fixture serves a known set of files on loopback. It captures one page at 800 and 390 CSS pixels, compares exported files to the server's buffers, stops the server, then checks the worker's message and WebAssembly initialization on the replay origin. The fixture uses a minimal valid WebAssembly module. The test deletes its temporary output.

| How the file was found | Fixture resources | What that establishes |
| --- | --- | --- |
| Chromium responses | HTML, CSS, main and helper scripts, worker, WASM, two SVGs | Eight resources were actually requested across the two viewports. One image appeared only on the narrow view, one only on the wide view. |
| Static discovery | Deferred module, nested re-export, unused CSS image, two source maps | Five additional files were retrieved through references. The deferred import never executed. |
| Embedded source text | `src/helper.ts` in a separate map and `src/theme.scss` in an inline CSS map | Two source texts were supplied inside existing resources. They add no requests. The main map listed `src/main.ts` without its text, and another entry was null. Neither yields a source file. |

The fixture has a known denominator of 13 HTTP resources. For an arbitrary site, a successful replay only covers tested states. To measure completeness on a project you own, compare the URL and hash inventory with the matching release's build manifest and asset directory. Evaluate unused assets, device variants, and feature-specific chunks separately. A build manifest may omit files from public directories or dynamic runtime URLs.

## Reading the evidence

1. **Delivered files.** `rebuild-pack/code/delivery.json` lists the observed and discovered responses under `files`. Use `discoverySource` and `observedIn` to distinguish browser observations from extra downloads. `sha256` identifies the stored decoded response body. Compression, original network framing and server configuration are outside this representation. `outputPath` points to a named copy when available; `blobPath` locates the stored body even for records without a named copy. Inline scripts, embedded images, and data URLs can remain inside a parent document or bundle.
2. **Original text supplied by a map.** `sources` points to `unbundled/sourcemap/` and records the containing asset ID. `exact source` means the text supplied by that map, which might itself represent an intermediate build step. The kit handles ordinary version 3 maps with `sourcesContent`, including JSON data URLs in standalone JS and CSS. It skips missing text and unsafe paths. Indexed maps with `sections` are outside this extractor's scope.
3. **Readable compiled code.** `compiled` points to unpacked or formatted JavaScript under `unbundled/`. A successful syntax check says the output parses. It cannot establish original variable names, TypeScript types, source tree, or behavior. Large and vendor bundles may skip formatting; the captured bytes remain available. API examples and inferred types describe observed responses only.
4. **Missing coverage.** Inspect `runtimeFailures`, `manifest.json` and `results.json`. Default discovery explores up to five routes, four static rounds, and a 500-record budget for adding static resources. Each configured profile exercises selected tabs, expandable controls and summaries. Other devices, arbitrary generated URLs, service-worker caches, live streams and unvisited states can be absent. The [profile guide](README.md#responsive-capture) lists supported response variants. Different bodies sharing the same replay key and selectors are ambiguous.

Chromium can transcode documents with a declared legacy character set before returning their bodies to Playwright. For example, the Windows-1252 fixture in `tests/e2e-profiles.test.ts` sends `Catálogo` with a one-byte `á`, but Chromium returns UTF-8 for that character. The hash covers the returned body. The original HTTP character set and the stored byte encoding may differ.

## Why the results differ from a source checkout

- [Vite's lazy imports](https://vite.dev/guide/features.html#glob-import) can emit separate chunks, and [Webpack tree shaking](https://webpack.js.org/guides/tree-shaking/) can remove unused code from deployed JavaScript. [Vite build options](https://vite.dev/config/build-options.html#build-sourcemap) also allow inlined assets and disable production source maps by default.
- [MDN's responsive image guide](https://developer.mozilla.org/en-US/docs/Web/HTML/Guides/Responsive_images) explains how the browser selects a candidate. A single viewport can miss alternatives. A [worker](https://developer.mozilla.org/en-US/docs/Web/API/Worker/Worker) may have a computed script URL. [Streaming WebAssembly](https://developer.mozilla.org/en-US/docs/WebAssembly/Reference/JavaScript_interface/instantiateStreaming_static) requires the correct response MIME type.
- [Chrome DevTools](https://developer.chrome.com/docs/devtools/javascript/source-maps) uses maps to relate deployed code to authored code. [ECMA-426](https://tc39.es/ecma426/) makes `sourcesContent` optional and permits null entries. The [HTTP SourceMap header](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/SourceMap) takes precedence over an annotation in the code.
- [Next.js Server and Client Components](https://nextjs.org/docs/app/getting-started/server-and-client-components) describes the server component payload: rendered results, client component references, and serialized props. The server implementation, database, private APIs and build pipeline cannot be inferred exactly from those outputs.
