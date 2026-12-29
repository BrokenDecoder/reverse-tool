# frontend-mirror-kit

Capture an authorized site's browser responses, discover referenced assets, export a rebuild pack, and compare a local replay or rebuild against the capture. Capture and verification use Playwright Chromium. The adjacent `obscura/` repository is independent.

Start with [What a browser can recover](BROWSER-DELIVERY.md) for the test fixture, evidence, and limits of source recovery.

## Quick Start (Windows PowerShell)

```powershell
cd "d:\Agent Browser\frontend-mirror-kit"
npm install
npm run typecheck
npm run test:all
```

If Playwright needs its matching Chromium revision:

```powershell
npx playwright install chromium
```

## MCP server for AI clients

The stdio MCP server exposes capture, evidence inspection, rebuild-pack generation, verification, and React reconstruction. It does not provide arbitrary shell or file tools. Start it from this directory with `npm run mcp`.

Set `MIRROR_MCP_WORKSPACE` to the directory the AI client is allowed to access. The server confines input and output paths to this directory. Output parents must already exist; capture, verification, and reconstruction destinations must not exist. Rebuild-pack generation also refuses existing pack output. Keep this workspace dedicated to trusted captures because the server can fetch public URLs and capture content returned by those sites.

Example MCP client configuration (use absolute paths and adapt the config shape to the client):

```json
{
  "mcpServers": {
    "frontend-mirror-kit": {
      "command": "node",
      "args": ["--import", "tsx", "D:/path/to/frontend-mirror-kit/src/mcp-server.ts"],
      "env": {
        "MIRROR_MCP_WORKSPACE": "D:/path/to/frontend-mirror-kit/agent-workspace"
      }
    }
  }
}
```

Create the workspace and output parent directories before connecting. The registered tools are:

- `mirror_capture_site`: create a bounded capture; rights mode is required and recorded as a user declaration.
- `mirror_inspect_capture`: read `manifest.json` and return recorded evidence.
- `mirror_build_rebuild_pack`: create the rebuild pack only if its output paths do not already exist.
- `mirror_verify_capture`: verify against an already-running HTTP(S) candidate and write results to a new report directory.
- `mirror_reconstruct_app`: create a separate React app; the kit enforces its owner/licensed capture requirement.

Tool results include an `evidenceType` and measured fields. The MCP instructions ask AI clients not to infer missing facts, but MCP cannot prevent a client model from making unsupported claims. Review generated captures and reports, especially when the site returns private or user-specific content. Local targets are denied unless `allowLocal` is explicitly enabled.

## CLI Commands

```powershell
# Example: an authorized local project already running on port 3000
npm run cli -- run http://127.0.0.1:3000 --allow-local --out .\extract-example --rights owner

# Generate a separate React project from the saved capture and compare it in Chromium
npm run cli -- reconstruct --dir .\extract-example --out .\editable-app --verify --reloads 1

# Capture desktop, tablet, phone and a dark French phone with reduced motion
npm run cli -- run http://127.0.0.1:3000 --allow-local --out .\extract-profiles --profiles .\profiles.example.json --max-routes 1 --rights owner

# Individual stages. Capture already runs discovery; repeat for a larger budget.
npm run cli -- capture http://127.0.0.1:3000 --allow-local --out .\extract-example --max-routes 5 --rights owner
npm run cli -- discover --dir .\extract-example --allow-local --max-rounds 6 --max-assets 1000
npm run cli -- pack --dir .\extract-example
# Keep replay running. Run gallery and verify in separate terminals.
npm run cli -- replay --dir .\extract-example --port 4173 --runner-port 4174
npm run cli -- gallery --dir .\extract-example --port 5173 --runner-port 5174
npm run cli -- verify --dir .\extract-example --origin http://127.0.0.1:4173 --reloads 3 --interactions
```

Use `--allow-local` only for trusted local fixtures. The entry URL and static fetcher check hostnames and literal IPs. These checks do not isolate Chromium or enforce DNS-level network restrictions. Run captures in an isolated test environment. `--include-external` expands collection to third-party resources; only enable it for authorized dependencies. Rights modes (`study` by default, `licensed`, `owner`) record a declaration. They do not establish permission.

For specific authorized CDNs, use `--asset-origins "https://images.example.org,https://fonts.example.org"` with `capture`, `run` or `discover`. Specify exact HTTPS origins without paths or wildcards. This option is mutually exclusive with `--include-external`. It adds external GET images, scripts, stylesheets, fonts and media to runtime recording, without adding external API calls or pages. Static discovery checks each redirect and cached chain against the selected origins. This controls collection; the live browser can still make other requests. `--no-discovery` skips the static asset pass on `capture` and `run`.

Use a new output directory for each build. Reusing a directory can reuse valid but stale responses from its checkpoint and leave older exported files on disk. Captured data may include private content and URLs. Review it before sharing; the pattern scan only flags some matches and leaves original bytes intact.

## Editable React reconstruction

`reconstruct` reads a trusted local capture with `rights.mode` set to `owner` or `licensed` at capture time. Study captures and undeclared rights are rejected. Choose a **new** output directory; existing directories are never overwritten. The source site can be offline. Generation uses the kit's dependencies to run TypeScript and esbuild, and leaves source files available for inspection if a build fails.

```powershell
cd .\editable-app
npm install
npm start                     # local preview at http://127.0.0.1:4173
# After edits in a second terminal, from the app directory:
npm run build                 # refresh the browser after building
```

- `src/components/` contains JSX for pages and semantic regions such as headers, navigation, sections and articles. Identical generated components are shared. `src/pages.ts` maps captured paths to variants. The app selects the nearest captured width, with theme, locale, motion, touch and pixel density used to distinguish similar profiles. CSS media queries continue to respond between those widths.
- `src/styles/` contains editable CSS, including captured keyframes and custom properties. `tokens.json` is a reference derived from sampled computed styles. Supported images and fonts are copied by hash into `public/assets/`. See `reconstruction.json` for page mappings and resource warnings.
- Linked stylesheets and inline style blocks expand captured `@import` dependencies in cascade order, including layers, `supports` and media conditions. Each root is limited to 16 levels, 128 imports and 8 MiB. Check `reconstruction.json` for missing, cyclic, ambiguous and oversized resources.
- The generator infers tabs, disclosures, recorded hover controls and dialogs from single-target `aria-controls` links. It includes keyboard navigation and Escape handling. Duplicate IDs and multi-target relationships are skipped. Forms cannot submit. Complex application state, canvas, media playback, original component boundaries and backend logic still need manual work.
- Fresh owner and licensed captures save `motionByViewport` for supported Web Animations API effects on the main document timeline. The generated `src/motion.ts` restores timing, phase and playback and honors reduced motion. It skips uncertain targets, unsafe property values and scroll timelines. The sampler records up to 64 effects with up to 80 keyframes each. Expired effects and original event triggers cannot be inferred.
- Fresh captures record host positions, base URLs and adopted stylesheets for accessible embedded content. Open shadow roots, slots and readable same-origin frames become editable JSX with scoped styles and controls. The included preview serves empty sandboxed frame documents at captured paths for iframe requests only. A generic static file server will need equivalent routing. Closed roots and inaccessible frames are excluded. For older captures, unmatched hosts are skipped with a warning; recapture to include placement and motion data.
- Optional `--mocks` binds matching text nodes to editable strings in `src/mocks/data.json`. It considers unique strings of 4–512 characters in same-origin captured JSON GET responses for the profile. Matches are inferred, so review them. There is no live API connection. Captured DOM text, assets, CSS and routes can contain private information even with mocks disabled.
- Optional `--verify` starts a temporary loopback preview, runs the existing screenshot, layout, accessibility and recorded interaction checks, then closes the server. `--reloads` defaults to 3. Inspect `verification/results.json` and `verification/_tools/diffs/` in the generated app. A failed or flaky comparison sets a nonzero CLI exit code and leaves the app intact. The original replay report stays in the capture directory.

## Responsive capture

`capture` and `run` default to a 1440×900 desktop and a touch-enabled 390×844 phone at 2× density. `--profiles` replaces those defaults. Start with [profiles.example.json](profiles.example.json). Each of the 1–24 profiles needs a unique name, width and height in CSS pixels, and `deviceScaleFactor`. Optional settings include `isMobile`, `hasTouch`, `locale`, `colorScheme`, and `reducedMotion`. The first profile supplies the main DOM and `design/tokens.json`.

Each route and profile can trigger up to eight clicks on selected tabs, closed disclosures and summaries. These heuristics cannot predict arbitrary site behavior. Use an isolated test account and `--max-clicks 0` to disable automatic clicking during capture. Increasing the profile or click count increases requests, run time and screenshot storage.

### Multi-step interaction capture

```powershell
npm run cli -- run http://127.0.0.1:3000 --allow-local --out .\interactive --max-routes 1 --explore-interactions --max-clicks 6 --max-assets 800 --reloads 3
```

`--explore-interactions` opts into a wider set of controls. The explorer looks again after each step so it can follow a menu into a tab, then open and close a dialog. It uses desktop hover for tooltip triggers and some navigation disclosures, taps on touch profiles, swipe gestures on horizontally scrollable carousels, and ArrowRight on carousel sliders. It relies on markup and accessible labels. It skips links, form controls inside forms, disabled controls and selected sensitive labels. Handlers can still have side effects. Use disposable test data.

`--max-clicks` counts all recorded actions per route and profile. The explorer examines the first 400 potential controls in the main document and follows one sequence, stopping on a URL change. A recorded action can have no visible effect. Inspect `beforeScreenshot`, `screenshot`, `stateDiff`, `triggeredUrls` and `semantics` in the interaction JSON. `run` automatically replays the sequence. Use `verify --interactions` for a separate local check. The verifier compares the state changes, destination path, accessible content and screenshots. It does not require the same request order or compare every animation frame.

`--max-assets` on `capture`, `run` and `discover` sets the total record ceiling for static discovery (default 500). Runtime responses are retained even if they exceed this value. If the runtime already supplied 600 records, a ceiling of 800 leaves room for 200 more. Discovery prioritizes explicit image, font, script and style preload hints in standalone React Flight responses before other candidates. External URLs require `--asset-origins` or `--include-external` and an eligible file extension for static discovery.

- `rebuild-pack/design/responsive.json` groups sampled styles, design tokens, media query results and observed animation timings and keyframes by profile. Compare widths on both sides of a breakpoint. A matching media query alone does not establish that a rule affected the layout. The sampler records unreadable stylesheets and flags its limits (20,000 CSS rules, 60 animations and 40 frames per animation). It samples before initial screenshots and can miss transitions that already finished or require later actions.
- Each route in `manifest.json` links to `rebuildPack.postJsDomByViewport`, `semanticsByViewport` and `interactionsByViewport`. Each recorded action links to a full-page screenshot and accessibility snapshot. Older captures retain their existing checks; recapture for the additional evidence.
- Runtime replay matches `Vary` selectors for `Accept`, `Accept-Language`, `Sec-CH-UA-Mobile` and `Sec-CH-Prefers-Color-Scheme`. If only `Accept` differs, replay can serve a unique compatible HTML document or image, so browsers can advertise different image formats. API fixtures require exact selectors. Missing or ambiguous matches return 404. Use the captured locale for manual replay.
- Manual `replay` defaults to the first captured profile (normally `desktop`). Use `replay --dir .\extract-example --profile mobile` to change it. This selects recorded responses; set the browser viewport separately. Local verification sends `X-Mirror-Profile` for each viewport, overriding the CLI default. When matching bodies differ, replay uses the profile only if the recorded observations identify one body. Different bodies for the same key within a profile remain capture failures. The programmatic server requires an explicit profile or header to resolve differences.
- Replay recognizes inline `.rsc.push` and `__next_f.push` text chunks with JSON string payloads. It joins chunks from the same receiver, rewrites local URLs, and updates React Flight text record lengths in UTF-8 bytes. Other script expressions and binary Flight payloads are outside this check.
- If an API request misses its exact URL, replay can match a single 13-digit `_` timestamp against another timestamp for the same profile, method, origin, path and remaining query parameters. This assumes `_` is a cache buster. GraphQL operations and React Server Component requests keep exact query matching.
- Storage retains the bytes Playwright returned. Chromium can convert declared text to UTF-8 before capture. The HTML decoder uses the HTTP charset, early meta declarations, UTF-8 validity and the recorded browser encoding to account for this. Conflicting or missing declarations can still be ambiguous. Rewritten HTML is served as UTF-8.

## Capture coverage

`capture` and `run` collect same-origin page links from each profile before clicks and after each recorded click. The browser resolves relative links against the document base. Download links, common asset extensions and credentials in links are excluded. Fragment-only differences are deduplicated. The entry page and sitemap seeds take priority within `--max-routes` (default 5).

`--max-scroll-steps` defaults to 12 per route and profile. Each step advances about three quarters of a viewport. The sweep collects links at intermediate positions, checks for growth, then returns to the top. Both document and panel sweeps track fetch, XHR, image and script requests that start during a step. Each step allows about two seconds for those requests to finish. Each sweep shares another three seconds across slow steps. Late timers and slower responses can still be missed.

With `--explore-interactions`, capture also saves a viewport PNG at each document scroll step. Use `--max-clicks 0` with this option to sample scroll positions without activating controls. Each route lists CSS pixel offsets and screenshot paths in `rebuildPack.scrollByViewport`. Verification automatically compares the offsets, sample counts and images, even without `--interactions`. See `attempts[].scrollImages` or **Visual Compare**. Screenshots fast-forward finite animations, so these checks cover sampled end states. Older captures need a fresh capture to include these samples.

`--max-panel-steps` sets a separate budget of 0–48 moves **shared across panels** for each route and profile. It defaults to the smaller of 12 and `--max-scroll-steps`. Set it to `0` to disable panel sampling. Setting only `--max-scroll-steps 0` disables both sweeps. To sample panels alone, supply a positive panel budget explicitly.

```powershell
npm run cli -- run http://127.0.0.1:3000 --allow-local --rights owner --out .\list-capture --max-scroll-steps 12 --max-panel-steps 24 --reloads 1
```

The kit samples up to eight scrollable axes, vertical first within each panel. A two-axis panel counts twice. Each move advances about three quarters of the panel's height or width, including right-to-left horizontal scrolling. It looks for `overflow: auto` or `scroll` and a rendered area of at least 32×32 CSS pixels. It skips editable fields. Frame documents can also scroll. The sweep restores offsets, including those of ancestor containers. Transform-only carousels, button-only slides and panels created after enumeration can escape detection.

Link discovery and panel sampling visit the main document, then up to 32 open shadow roots and browser-readable iframe documents in breadth-first order. Closed shadow roots are invisible to this traversal. Cross-origin and opaque sandboxed frames are skipped. `rebuildPack.embeddedByViewport` points to the pre-click evidence for each profile. Each record includes the host tag, parent index (0 for the main document, otherwise one-based), markup, text, links and control attributes. Verification compares structure, frame paths, text, link destinations and selected control attributes. A difference saves `_tools/diffs/*_embedded.actual.json`. The markup is for inspection and may contain private data or executable code. Automatic clicking does not enter frames.

Inspect `coverage` in `manifest.json` or `results.json`, the gallery overview, or the rebuild brief. A verification pass applies only to the captured states. These warnings describe capture scope:

- `routeLimitReached`: at least one eligible destination was omitted.
- `incompleteScrolls`: the document had more vertical content when the sweep stopped or a request timed out (`timedOut: true`).
- `incompletePanels`: counts of panels left unfinished per route and profile, including disabled sampling, exhausted budgets, stalled or detached panels, and request timeouts. Increasing the budget helps only when the step limit is the cause.
- `incompleteEmbedded`: inaccessible frames, roots beyond the 32-root budget, or truncated records. The sampler keeps up to 256,000 markup characters per root (2 million total), 16,384 text characters and 256 control or link elements per root.

For each route, `rebuildPack.panelsByViewport` points to JSON files with scroll positions, content heights, screenshots and up to 8,192 characters of rendered panel text per sample. `textTruncated` flags clipping. Verification repeats these sweeps automatically on new captures, compares samples in order and lists results in `attempts[].panelImages` and the gallery's **Visual Compare** tab. Older captures without panel evidence retain their previous verification behavior. A text difference writes a `.actual.json` file to `_tools/diffs/`. Treat these files as sensitive if the page contains private content.

## Editable static HTML

For sites you own or are licensed to reproduce, add `--static-export` to `capture` or `run` with an explicit `--rights owner` or `--rights licensed` declaration. A live capture is required to read the rendered DOM and browser stylesheets.

```powershell
npm run cli -- run http://127.0.0.1:3000 --allow-local --out .\editable --rights owner --static-export --max-clicks 0 --reloads 1
```

Open `editable/rebuild-pack/static/home/desktop.html` for a capture starting at `/`. The CLI's `staticFiles` and the manifest's `rebuildPack.staticByViewport` list every file and warnings. Each page contains editable pre-click HTML, inline CSS, declarative open shadow roots, sandboxed `srcdoc` frames and available PNG, JPEG, GIF, WebP and AVIF images. The budget for images copied from captured responses is 8 MiB per page. Source scripts, inline handlers, form destinations, input values, navigation targets and `data-*` attributes are removed. Styles depending on those attributes can change.

These files are a starting point for a static rebuild. Application behavior, imported stylesheets, external fonts and CSS background assets, canvas pixels and media playback can be missing. Treat exports as untrusted and review them in an isolated browser. `run` verifies the interactive replay separately. Its result does not certify the static export.

## Inspecting results

- Check `coverage.accessBlocks` first. Main-document 401/403 responses, recognized login redirects and some visible English sign-in requirements stop exploration of the affected profile. The visible prompt and already loaded resources may still be saved for diagnosis. Detection is heuristic. Blocked profiles skip comparisons, prevent packing and reconstruction, and cause a nonzero exit. An ordinary sign-in link alone does not trigger this rule.
- `results.json` → `diagnostics.access` reports eligible views out of captured route/profile pairs. A view is eligible if no access barrier was detected. This count excludes unvisited routes and says nothing about missing assets or image quality. Older captures without an access check omit this field.
- When verification fails before comparing any images, the view's `pixelMismatchRatio` and `ssim` are `null` and the view is omitted from `topWorstDiffs`.
- `diagnostics` groups runtime capture and replay failures. Counts include repeat events across loads. Examples omit query strings and fragments. Full URLs may appear elsewhere. Persistent panel screenshot timeouts are reported after one retry; other panels can still be inspected.
- During initial verification each load allows two main-frame navigation requests per path and up to six distinct paths. The verifier stops further matching requests and reports `Repeated navigation` if either limit is exceeded. This can reject pages that intentionally reload several times. Recorded interactions and subframes are exempt.
- Empty HTTP 200 responses are accepted only for explicitly zero-length fetch/XHR acknowledgements with plain-text or binary MIME type and a compatible URL. Empty JSON, missing files and truncated bodies remain failures.
- Open `rebuild-pack/code/delivery.json` for URLs, viewport observations, discovery method, hashes, source-map links, and paths relative to the capture directory. `rebuild-pack/deployed/` contains named copies of decoded frontend resources. Use `replay` to run them with their original URL relationships.
- `--verify-static-hashes` requests up to 200 eligible GETs again for independent comparison. The normal hash check verifies local bytes. Both checks have separate results in `manifest.json`.
- `run` verifies local replay and checks recorded controls for every profile. `verify` accepts a separate candidate origin and checks controls only with `--interactions` on loopback. `results.json` includes per-load viewport, full-page and interaction metrics, failures, and diff paths. The gallery's **Visual Compare** tab shows initial and post-click differences.
- The default checks require identical screenshot dimensions, at most 5% pixel mismatch overall, at most 30% mismatch in overlapping 64×64 image-pixel windows sampled every 32 pixels, SSIM of at least 0.95, and at most 8 CSS pixels of layout shift. Missing or extra tracked boxes also fail. Accessibility snapshots are compared exactly after normalizing same-origin URLs. Inspect `_tools/diffs/*.actual.yml` for changed text or accessible names. Time-dependent content can cause differences even on an unchanged build.
- Both `failed` and `flaky` produce nonzero exits. A single bad load among three is flaky unless there was a blocked external request, a blocked WebSocket or a capture integrity failure. Static discovery misses are reported separately; an unused missing file need not break visual replay.

## Repeating the fidelity benchmark

See the [before and after results](FIDELITY-RESULTS.md) for the individual checks, environment and scope.

For an authorized capture, `reconstruct --dir <capture> --out <new-project> --verify --repair` can try one CSS correction using recorded colors and padding on selected elements with unique IDs. It keeps the change only if all measured views pass (at least 0.98 SSIM, at most 2% overall pixel mismatch and at most 4 CSS pixels of box shift), the other verification checks pass, and the proposal preserves or improves the baseline view scores. The baseline and proposal reports remain separate under `verification/`. The `repair` field in `reconstruction.json` records the outcome. This cannot restore missing logic, markup or data. Run `npm run test:repair` to check acceptance and rollback.

`node --import tsx bench/local.ts <scratch-directory> [loads]` compares offline replay and editable React on 17 local routes across desktop and phone. Set `loads` to `3` to verify each view in three fresh browser contexts against the same capture. The default is one load per view. `node --import tsx bench/public.ts <scratch-directory> [round ...]` records anonymous study-mode replay results for up to eight public pages, including deadlines, budgets and incomplete coverage. These are separate sets of measurements.

`npm run test:coverage-sites` runs four offline cases covering a documentation site, phone navigation, a growing news feed and a deliberately short scroll budget. Each case shuts down its source server before packing and replay.

`npm run test:scroll` exercises virtualized rows, delayed feeds, disappearing containers, scroll restoration and panel budgets. See [research and results](FIDELITY-RESULTS.md#independent-scroll-panels-and-delayed-feeds).

`node --import tsx --test tests/e2e-dynamic-replay.test.ts` checks dynamic image, script and link URLs, profile-specific responses, timestamped requests and a delayed feed. Replay rewrites known URLs assigned through common DOM properties and `setAttribute`. Scripts that construct markup in other ways can still trigger the offline content security policy.

`node --import tsx --test tests/e2e-interactions.test.ts` checks animation endpoints, geometry diagnostics, swipe and keyboard input, and multi-step desktop and touch sequences over three offline loads.

`npm run test:embedded` runs 40 comparisons across five profiles. `npm run test:all` also covers browser access boundaries, evidence limits, legacy panel baselines and opening static files offline. See [the 40-round results](FIDELITY-RESULTS.md#embedded-content-and-horizontal-scrolling).

`npm run test:reconstruct` runs the 50 numbered reconstruction checks (01–10 resources, 11–20 controls, 21–30 markup, 31–40 motion, 41–50 embedded content) plus regression checks. Local fixtures shut down the source before generating, typechecking, building and verifying React apps. These checks cover specific behaviors; they do not measure accuracy across 50 independent sites.

`npm run test:fidelity` compares ten profiles (320–1440 CSS pixels) with ten scenarios on one local shop fixture. It uses one fresh load per combination and checks one disclosure on each. Three scenarios should pass: unchanged content, a harmless class change and localized offline replay. Seven should fail: changed price, changed accessible name, a recolored icon, recoloring or changing the text of the opened panel, broken disclosure and removed footer. A correct rejection counts as a successful test. The score measures these 100 decisions only. `npm run test:all` also runs the separate localization, browser delivery, gallery, multi-load and integrity tests.

## Safety & Design Highlights

- **Content-addressed storage (`blobs/<sha256>`)**: avoids Windows `MAX_PATH`, query-string, reserved-name, and illegal-character failures.
- **T0 integrity guards**: rejects HTTP 200 HTML SPA fallbacks, checks magic bytes (`.wasm`, `.png`, `.woff2`, `.jpg`, `.gif`, `.webp`), detects truncation, treats `401`/`403` and login redirects as terminal `locked`.
- **AST-first discovery**: `parse5` (HTML), `lightningcss` (CSS), and `oxc-parser` (ESM, dynamic `import()`, `Worker`, `WASM`, Vite `__vite__mapDeps`, Webpack runtime chunk maps, Next.js `_buildManifest.js` & RSC Flight payloads, `sourceMappingURL`).
- **Offline replay proxy**: strips SRI `integrity`, maps captured `<base>` paths to local directories, resets unknown absolute bases to `/`, serves rewritten pre-hydration HTML, distinguishes `RSC: 1` header, matches GraphQL by `(pathname, operationName, canonicalVariablesSha256)`, enforces offline-only CSP, blackholes analytics with `204`.
- **Dual-origin preview runner**: serves isolated previews on port `4174` separate from replay/gallery ports.
- **AI Rebuild Pack (`rebuild-pack/`)**: `00-brief.md` (with untrusted-data notice), `design/tokens.json`, `design/assets-map.json`, deduplicated `design/svgs/`, per-route semantic DOM/a11y/layout boxes/interactions, `api/mocks/` + `api/types.d.ts`, `unbundled/sourcemap/` (`exact source`), `unbundled/clean/` (`compiled module`, esbuild parse-verified), and `_tools/secrets-scan.json`.
