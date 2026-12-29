# Responsive capture benchmark

## Local reconstruction and public replay study

The paired local benchmark used Playwright Chromium `161.0.8219.4`, a 960×600 desktop viewport and a 390×640 phone viewport at device scale 1, and one fresh replay and React load per route and profile. It requires at most 2% pixel mismatch overall, at most 30% in any checked image region, at least 0.98 SSIM, and at most 4 CSS pixels of layout shift. It also checks route evidence, accessibility, offline requests, and the expected recorded actions. The source fixture shuts down before both comparisons.

| Metric | Offline replay before / after | React before / after |
| --- | ---: | ---: |
| Views passing all checks | 34/34 → 34/34 | 18/34 → 34/34 |
| Worst pixel mismatch | 0% → 0% | 9.79% → 0% |
| Lowest SSIM | 1.000 → 1.000 | 0.903 → 1.000 |
| Largest box shift | 0 px → 0 px | 82 px → 0 px |
| Recorded actions reached | 18/18 → 18/18 | 16/18 → 18/18 |

The 16 original React failures covered temporary blob images, constructed and script-edited stylesheets, disabled stylesheets, document attributes used by CSS selectors, popovers, and exclusive details groups. The paired benchmark ran without automatic repair. An intermediate run missed one desktop lazy image in the full-page screenshot; it passed in the two later runs. The final run still warned about an omitted resource reference in the desktop responsive-image fixture; the visible image matched. Each run has one load per view, so these measurements do not establish a flake rate or production-site fidelity.

The separate eight-page **public study** used one anonymous route, two profiles, one scroll step and one replay load per page. The first run hit the 150-second deadline for Example, Wikipedia, Vite, Linear, and Three.js. Tailwind CSS and Stripe exceeded the 12-megapixel image budget. Python's docs matched both profiles visually and failed because replay blocked an external analytics script. After changing how navigation settles, Example passed both profiles in 36.4 seconds, and Python's docs reproduced the analytics failure in 27.9 seconds. The other six pages were measured in the first run only. The supplied McMaster-Carr views show a login wall, so they provide no evidence of catalog fidelity.

| Public page | First run | Follow-up |
| --- | --- | --- |
| example.com | Deadline | Both profiles passed; 0% mismatch |
| wikipedia.org | Deadline | — |
| docs.python.org/3/ | Failed: analytics script blocked | Same failure; 0% mismatch in both profiles |
| vite.dev | Deadline | — |
| tailwindcss.com | Image budget | — |
| linear.app | Deadline; 6 runtime capture failures | — |
| stripe.com | Image budget; 3 runtime capture failures | — |
| threejs.org | Deadline | — |

Run `bench/local.ts` and `bench/public.ts` as described in the README. The tools write per-view JSON to the supplied scratch directory.

## Local shop benchmark

On December 27, 2026, the kit passed all 100 checks in [the local shop benchmark](tests/fidelity-100.test.ts). The first run passed 15. The final run also checked the reason for each rejection, the presence of both initial screenshots and one interaction screenshot, and the absence of console errors and blocked external requests.

| Scenario | Expected decision | First run: checks passed | Final: checks passed |
| --- | --- | ---: | ---: |
| Unchanged page | Accept | 1/10 | 10/10 |
| Class change with no visual effect | Accept | 1/10 | 10/10 |
| Localized offline replay | Accept | 1/10 | 10/10 |
| Price changes from $25 to $26 | Reject | 0/10 | 10/10 |
| Accessible name changes from In stock to Sold out | Reject | 0/10 | 10/10 |
| 44×44 icon changes color | Reject | 0/10 | 10/10 |
| Expanded panel changes color | Reject | 0/10 | 10/10 |
| Expanded panel text changes | Reject | 1/10 | 10/10 |
| Details button stops working | Reject | 1/10 | 10/10 |
| Footer disappears | Reject | 10/10 | 10/10 |
| **Total** | | **15/100** | **100/100** |

Each cell counts profiles that met **all** assertions for the scenario. A failed check can mean the evidence was missing even if the decision was correct. The first run's 85 failures therefore cannot be interpreted as 85 incorrect decisions.

## Method and scope

The benchmark captures one local shop at ten widths: 320, 375, 430, 600, 767, 768, 820, 1024, 1280 and 1440 CSS pixels. Profiles also vary density, touch, mobile layout, language, color scheme and motion preference. The shop changes columns at 768 pixels and requests different content when Details opens. Each scenario uses a fresh browser context per profile and a single load. The offline scenario checks that the French or English response and the relevant compact or wide panel content were captured.

The final run accepted all 30 expected matches, each with zero measured pixel mismatch, and rejected all 70 deliberate changes. These are repeatable checks on a single fixture. They do not estimate the percentage of a production site recovered, cover every interaction, or measure recovery of original source code. Additional tests replay localized HTML and CSS after stopping their source server and check multi-load behavior separately.

## Reproduce

Environment: Windows, Node.js 26.13.0, Playwright 1.66.1, Chromium 161.0.8219.4. From `frontend-mirror-kit/` with dependencies installed:

```powershell
npm run typecheck
npm run test:fidelity  # 100 checks
npm run test:all       # includes the 100 checks; 226 passed across 22 suites
```

The commands exercise the current implementation. The first-run column records the historical run. Test fixtures use temporary directories and remove them on completion.

## Additional offline coverage checks

Run `npm run test:coverage-sites` for [four separate cases](tests/e2e-coverage.test.ts). Each uses a local HTTP server, runtime capture without static discovery, and two Chromium profiles (800×480 desktop and 375×560 touch). The source server stops before packing and verification. These results are separate from the 100 shop checks.

| Case | First observation | Verified behavior |
| --- | --- | --- |
| Documentation | Replay looked for `/docs.css` at the root. | `/manual/docs.css` applies and both pages replay. |
| Travel directory | Only the entry page was recorded. | The phone layout reveals `/map`; opening Trips adds `/trips?day=1`. A fourth destination triggers a route limit warning. |
| News feed | Capture and replay agreed after loading only the first additional story. | Both profiles request all three stories and show the last article in their rendered DOM. |
| Long page | Added as a control for partial coverage. | One scroll step leaves both profiles short of the bottom. Both appear in the coverage report despite matching screenshots. |

All 14 route/profile comparisons across the four cases passed with zero measured pixel mismatch. The full suite passed 231 tests across 22 suites, including the original 100 checks. These fixtures use known expected routes and content so that an incomplete capture cannot pass solely by matching its own replay.

## Independent scroll panels and delayed feeds

### Why the previous checks missed rows

- [MDN: Intersection Observer API](https://developer.mozilla.org/en-US/docs/Web/API/Intersection_Observer_API) explains how an element can serve as the intersection root. Scrolling the outer document can leave a loading trigger clipped inside its panel.
- [web.dev: Virtualize large lists](https://web.dev/articles/virtualize-long-lists-react-window) describes how lists recycle DOM nodes. On the local test page, the link at 180 CSS pixels disappears when the panel returns to the top. A final DOM snapshot loses that link.
- [Playwright: Request lifecycle](https://playwright.dev/docs/api/class-request) distinguishes receiving response headers from finishing the body. The old document sweep waited about 320 ms at the bottom. A fixture that waits 550 ms before replying exposed the missed next page. The updated sweep tracks requests that start during a move and allows a short interval for DOM updates after completion.

### What was measured

Run `npm run test:scroll` for [the nine regression tests](tests/e2e-scroll.test.ts). The first six checks failed on the previous implementation. All nine passed after the changes. The full suite passed 240 tests across 23 suites, with no skipped tests. Type checking passed.

| Test | Observation after the changes |
| --- | --- |
| Recycled row | Both profiles discovered `/middle` while the link was mounted and restored the first row afterward. |
| Delayed panel | Both profiles captured `/late.json` and rendered the final report. |
| Offline replay | With the source server stopped, both desktop and phone reproduced the panels with zero measured pixel mismatch. |
| Changed candidates | A one-letter change, a different row color and loss of scrolling each failed verification on both profiles. The viewport image alone had zero measured mismatch in each case. |
| Delayed document | The second article was present after a 550 ms response triggered growth. |
| Partial capture | A detached panel was counted as unfinished, and capture continued with the next panel. Nonzero offsets were restored even after a simulated write failure. |

Separate CLI smoke checks used a panel needing three moves. Budgets of 0 and 1 reported incomplete coverage on desktop and mobile, 4 finished both, and 49 was rejected. The limits are implementation choices to bound capture time and disk use. The tests use local Chromium fixtures. They do not measure the percentage of an arbitrary site's rows recovered. A panel can change between samples, and a matching sampled row does not establish that every underlying record was visited.

## Embedded content and horizontal scrolling

`npm run test:embedded` runs [eight scenarios](tests/e2e-embedded-40.test.ts) at 320, 390, 600, 768 and 1024 CSS pixels. Each comparison uses one fresh Chromium load. Two profiles use an RTL shelf; three use LTR. The local fixture includes a nested open shadow tree, a snapping shelf, and a same-origin frame with a shadow button. The source server stops after capture. Before implementation, the 320-pixel checks observed no shelf sample and missed a changed frame link and an offscreen color change.

| Scenario | Expected decision | Correct decisions |
| --- | --- | ---: |
| Offline replay | Accept | 5/5 |
| Unchanged candidate | Accept | 5/5 |
| Harmless class addition | Accept | 5/5 |
| Changed shadow link | Reject on link destination | 5/5 |
| Changed relative frame link | Reject on link destination | 5/5 |
| Changed button label inside a frame's shadow root | Reject on control attributes | 5/5 |
| Recolored second slide | Reject on panel screenshot | 5/5 |
| Disabled scrolling | Reject on panel count | 5/5 |

The first run after implementation passed 38/40 assertions. Both phone profiles rejected disabled scrolling for the expected reason, but changing `overflow` also changed a few pixels of text before scrolling. For that scenario on those two profiles the test allows 0.1% initial mismatch and requires the panel-count failure. All other cases require zero measured initial mismatch. Production thresholds are unchanged. The final matrix passed 40/40, comprising 15 matches and 25 correct rejections. This measures one fixture and these specific changes.

[Boundary tests](tests/embedded.test.ts) check link bases, inaccessible and closed trees, clipping, scroll restoration and legacy baselines. A CLI smoke run discovered two routes via a shadow link and a relative frame link, produced six static pages for three routes across two profiles, and passed replay verification.

## Static export

[The static export fixture](tests/e2e-static-export.test.ts) uses a linked responsive stylesheet, an adopted shadow stylesheet, a PNG and a script-updated frame. After stopping the source server, the test opens each exported file offline, checks the DOM, styles and image, and compares it with the original viewport screenshot. Neither file made HTTP requests. The 360×400 result had 0.0229% mismatch and SSIM 0.999971. At 640×400 it measured 0.0141% and 0.999992. The differing pixels were in the frame text at 360px. Both tests use a 0.1% overall mismatch limit, a 3% local patch limit and SSIM above 0.995. These are static visual checks; the exported pages omit application behavior.

The combined run passed **285 tests across 33 suites** with zero skipped, including the original 100 comparisons and the 40 new ones. `npm run typecheck` passed.

## Interaction and replay checks, December 28, 2026

The Linear homepage study used Chromium 161.0.8219.4. Each load started in a fresh context with external network requests blocked. Verification compared both viewport and full-page screenshots, sampled panels, and the recorded controls. Each profile passed three consecutive loads.

| Profile | Actions per load | Panel samples per load | Images across three loads |
| --- | --- | ---: | ---: |
| Desktop, 1440×900 | Hover Product, click Issue | 0 | 12 |
| Touch, 390×844 at 2× | Tap the navigation button to open the site menu | 4 | 21 |

Across these 33 comparisons the maximum measured pixel mismatch was zero, minimum SSIM was 1, and maximum measured layout shift was 0 CSS pixels. No console errors or external requests were reported. All 745 stored responses matched their recorded hashes. This checks local storage integrity. The run did not independently download the assets a second time. The capture stopped at one route. The `/customers` and `/method` component requests returned 200 for each profile; those destinations were not tested as full pages.

The inventory contained 465 delivered scripts, 750 unpacked modules and 390 formatted compiled files. The pack rejected 70 additional unpacker outputs during parsing. No original sources were recovered from source maps. The same script can produce multiple modules.

[Interaction tests](tests/e2e-interactions.test.ts) exercise a local menu, tooltip, dynamically mounted tab, delayed slide, dialog, touch swipe and slider key. The menu sequence runs on both profiles for three loads with the source server stopped. The swipe and slider key use a separate browser fixture.

[Scroll tests](tests/e2e-scroll.test.ts) cover a later addition: a fixed overlay appears only between 200 and 500 CSS pixels down a local page. The verifier initially accepted a candidate with the reveal disabled. With scroll screenshots enabled, it accepts the offline replay and flags the changed candidate at 345px despite zero full-page mismatch at the top. The Linear capture predates these intermediate document screenshots.

## Editable React reconstruction

`npm run test:reconstruct` passed 54/54 tests, with zero skipped or cancelled. The 50 numbered checks exercise specific features. Four additional tests cover markup filtering, rights and output directories, stale host evidence, and an end-to-end responsive build.

| Checks | Evidence | Result |
| --- | --- | ---: |
| 01–10 | [CSS imports, local resources and limits](tests/reconstruct-resources.test.ts) | 10/10 |
| 11–20 | [Keyboard, hover, disclosure, tab and dialog behavior in Chromium](tests/reconstruct-controls.test.ts) | 10/10 |
| 21–30 | [JSX attributes and syntax for SVG, images, tables, lists and controls](tests/reconstruct-attributes.test.ts) | 10/10 |
| 31–40 | [Web Animations API sampling, validation, replay and reduced motion](tests/reconstruct-motion.test.ts) | 10/10 |
| 41–50 | [Generated shadow trees and same-origin frames in Chromium](tests/e2e-reconstruct-embedded.test.ts) | 10/10 |

The first embedded reconstruction run failed all ten checks. The generator now matches each host by its position within its parent tree, tag and ID. The final run passed verification at 800×480, including a frame with a relative stylesheet and nested shadow content. An extra test checks that stale and incomplete records do not cause raw frame markup to be copied.

The [responsive build](tests/e2e-reconstruct.test.ts) passed verification for two routes at 360×600 and 960×600, with four recorded interactions across those comparisons. The test then edited a mock product name, rebuilt, and checked the changed text, imported CSS, animation phase, reduced motion, keyboard navigation, responsive footer and second route. Both end-to-end fixtures stopped the source server before reconstruction. They used one verification load per route and profile. These results apply to local fixtures. The Linear figures above measure replay of captured resources, a separate operation.

A separate CLI smoke check used `reconstruct --verify --reloads 1` on a 480×400 local page with a heading and text projected through an open shadow slot. The source was offline. The generated app built with three components and no warnings. The verifier reported zero pixel mismatch and SSIM 1 on that page.

## Access checks and CDN replay

The McMaster-Carr homepage returned HTTP 200 but displayed “To continue browsing, please log in” on desktop and mobile. Both runs used study mode, one route, no clicks and no static asset discovery. The second run added `https://images1.mcmaster.com` as the only external asset origin. No credentials were used.

| Observation | Initial run | Retest |
| --- | ---: | ---: |
| Stored responses matching their recorded hashes | 71/71 | 144/144 |
| Responses from the image host | 0 | 65 |
| HTTP 403 / 404 events | 8 / 2 | 6 / 2 |
| Rejected empty bodies | 4 | 2 |
| Visual comparison attempts | 6 failed | 0 attempted, both profiles blocked |

The catalog remained inaccessible. No visual fidelity score is available. These live samples were taken at different times, so changes in request counts cannot all be attributed to the code changes.

The separate [local readiness tests](tests/e2e-readiness.test.ts) include an accessible catalog with a login link, a hidden login dialog, an image from a second origin, and an explicitly empty HTTP 200 acknowledgement. The verifier measured zero pixel mismatch at 420×380 after both source servers stopped. A visible login requirement in another fixture prevented further exploration, packing and comparison.

In a mixed-access fixture, the wide view passed offline and the narrow view required login. The report showed 1 of 2 views eligible and marked the run failed. A separate scripted reload loop stopped before screenshot comparison, with `Repeated navigation` in the diagnostics and both image metrics set to `null`.
