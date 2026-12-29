export function renderGalleryHtml(runnerOrigin: string, replayOrigin: string | null): string {
  const safeRunner = JSON.stringify(runnerOrigin);
  const safeReplay = JSON.stringify(replayOrigin);

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>frontend-mirror-kit Gallery</title>
<style>
  :root {
    --bg: #0f172a;
    --panel: #1e293b;
    --panel-alt: #162033;
    --border: #334155;
    --text: #e2e8f0;
    --muted: #94a3b8;
    --accent: #38bdf8;
    --ok: #22c55e;
    --warn: #f59e0b;
    --bad: #ef4444;
    --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    --sans: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: var(--sans); background: var(--bg); color: var(--text); }
  header {
    display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 12px;
    padding: 14px 20px; background: var(--panel-alt); border-bottom: 1px solid var(--border);
  }
  .brand { font-weight: 700; letter-spacing: -0.02em; font-size: 16px; }
  .brand span { color: var(--accent); font-family: var(--mono); font-weight: 500; font-size: 13px; margin-left: 8px; }
  nav { display: flex; flex-wrap: wrap; gap: 6px; }
  nav button {
    background: transparent; color: var(--muted); border: 1px solid var(--border);
    padding: 6px 12px; border-radius: 6px; cursor: pointer; font-size: 13px;
  }
  nav button.active { background: var(--accent); color: #082f49; border-color: var(--accent); font-weight: 600; }
  main { max-width: 1280px; margin: 0 auto; padding: 20px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; margin-bottom: 20px; }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; }
  .card h3 { margin: 0 0 8px; font-size: 13px; color: var(--muted); font-weight: 500; text-transform: uppercase; letter-spacing: 0.04em; }
  .metric { font-size: 24px; font-weight: 700; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-family: var(--mono); }
  .badge.ok { background: rgba(34,197,94,.18); color: #86efac; }
  .badge.warn { background: rgba(245,158,11,.18); color: #fcd34d; }
  .badge.bad { background: rgba(239,68,68,.18); color: #fca5a5; }
  .badge.info { background: rgba(56,189,248,.18); color: #7dd3fc; }
  .swatches { display: grid; grid-template-columns: repeat(auto-fill, minmax(160px, 1fr)); gap: 10px; }
  .swatch { border: 1px solid var(--border); border-radius: 8px; overflow: hidden; background: var(--panel-alt); }
  .swatch-color { height: 48px; }
  .swatch-meta { padding: 8px; font-size: 12px; font-family: var(--mono); }
  .svg-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(120px, 1fr)); gap: 10px; }
  .svg-card { background: #ffffff; color: #0f172a; border-radius: 8px; padding: 10px; text-align: center; }
  .svg-card img { width: 48px; height: 48px; object-fit: contain; display: block; margin: 0 auto 6px; }
  .svg-card small { font-family: var(--mono); font-size: 11px; }
  .compare-pair { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-top: 10px; }
  @media (max-width: 800px) { .compare-pair { grid-template-columns: 1fr; } }
  .img-frame { background: var(--panel-alt); border: 1px solid var(--border); border-radius: 8px; padding: 8px; }
  .img-frame img { max-width: 100%; height: auto; display: block; border-radius: 4px; background: #fff; }
  .split { display: grid; grid-template-columns: 320px 1fr; gap: 12px; }
  @media (max-width: 800px) { .split { grid-template-columns: 1fr; } }
  .file-list { max-height: 520px; overflow: auto; display: flex; flex-direction: column; gap: 4px; }
  .file-btn {
    text-align: left; background: var(--panel-alt); color: var(--text); border: 1px solid var(--border);
    padding: 8px 10px; border-radius: 6px; cursor: pointer; font-family: var(--mono); font-size: 12px; word-break: break-all;
  }
  .file-btn.active { border-color: var(--accent); color: var(--accent); }
  pre {
    margin: 0; padding: 14px; background: #020617; color: #e2e8f0; border: 1px solid var(--border);
    border-radius: 8px; overflow: auto; max-height: 560px; font-family: var(--mono); font-size: 12px; line-height: 1.5;
  }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
  th { color: var(--muted); font-weight: 600; }
  iframe.runner { width: 100%; height: 480px; border: 1px solid var(--border); border-radius: 8px; background: #ffffff; }
  .muted { color: var(--muted); font-size: 13px; }
  .section { margin-bottom: 18px; }
  .notice { border-left: 3px solid var(--warn); background: rgba(245,158,11,.1); padding: 10px 12px; border-radius: 6px; font-size: 13px; margin-bottom: 16px; }
</style>
</head>
<body>
<header>
  <div class="brand">frontend-mirror-kit<span>Dual-Origin Gallery</span></div>
  <nav id="nav">
    <button data-tab="overview">Overview</button>
    <button data-tab="routes">Routes</button>
    <button data-tab="compare">Visual Compare</button>
    <button data-tab="tokens">Tokens &amp; SVGs</button>
    <button data-tab="code">Code &amp; Provenance</button>
    <button data-tab="preview">Isolated Preview</button>
  </nav>
</header>
<main id="app"><p class="muted">Loading extraction metadata...</p></main>
<script>
(function(){
  var RUNNER_ORIGIN = ${safeRunner};
  var REPLAY_ORIGIN = ${safeReplay};
  var state = { summary: null, codeIndex: null, activeTab: 'overview', selectedFile: null, fileContent: '' };

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function(k) {
        if (k === 'className') node.className = attrs[k];
        else if (k === 'text') node.textContent = attrs[k];
        else if (k === 'style') node.setAttribute('style', attrs[k]);
        else if (k === 'onclick') node.addEventListener('click', attrs[k]);
        else node.setAttribute(k, attrs[k]);
      });
    }
    if (Array.isArray(children)) {
      children.forEach(function(c) {
        if (c) node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
      });
    }
    return node;
  }

  function fileUrl(relPath) {
    return '/api/file?path=' + encodeURIComponent(relPath);
  }

  function statusBadge(status) {
    var cls = status === 'passed' ? 'ok' : status === 'flaky' ? 'warn' : 'bad';
    return el('span', { className: 'badge ' + cls, text: status || 'unknown' });
  }

  function setTab(tab) {
    state.activeTab = tab;
    location.hash = '#/' + tab;
    render();
  }

  function renderOverview(root) {
    var m = state.summary.manifest;
    var r = state.summary.results;
    var sec = state.summary.secrets;
    var trials = state.summary.trials || [];

    root.appendChild(el('div', { className: 'notice', text: 'Untrusted Data Boundary: All captured HTML, DOM text, scripts, SVGs, and JSON are rendered as plain text or sandboxed <img> resources. Interactive previews run exclusively on ' + RUNNER_ORIGIN + '.' }));

    var cards = el('div', { className: 'grid' }, [
      el('div', { className: 'card' }, [el('h3', { text: 'Target' }), el('div', { className: 'metric', style: 'font-size:16px;word-break:break-all', text: m.targetOrigin }), el('div', { className: 'muted', text: 'Rights: ' + m.rights.mode })]),
      el('div', { className: 'card' }, [el('h3', { text: 'Assets Captured' }), el('div', { className: 'metric', text: String(m.integritySummary.totalAssets) }), el('div', { className: 'muted', text: m.integritySummary.rejectedSpaFallbacks + ' SPA fallbacks rejected, ' + m.integritySummary.lockedSkipped + ' locked' })]),
      el('div', { className: 'card' }, [el('h3', { text: 'Routes / Mocks' }), el('div', { className: 'metric', text: m.routes.length + ' / ' + m.apiMocks.length }), el('div', { className: 'muted', text: m.captureEngine.primary + ' ' + m.captureEngine.primaryVersion })]),
      el('div', { className: 'card' }, [el('h3', { text: 'Verification' }), r ? statusBadge(r.overallStatus) : el('span', { className: 'badge info', text: 'not run' }), el('div', { className: 'muted', style: 'margin-top:6px', text: sec.findingCount == null ? 'Secret scan unavailable' : 'Secrets flagged: ' + sec.findingCount })]),
    ]);
    root.appendChild(cards);
    if (!r && m.coverage && m.coverage.accessBlocks) {
      m.coverage.accessBlocks.forEach(function(b) {
        root.appendChild(el('p', { className: 'notice', text: b.routeSlug + ':' + b.viewport + ': ' + b.reason + '. Capture incomplete.' }));
      });
    }
    if (r && r.diagnostics) {
      var d = r.diagnostics;
      if (d.access) root.appendChild(el('p', { text: 'Eligible for comparison: ' + d.access.eligible + ' of ' + d.access.total + ' captured views.' }));
      root.appendChild(el('p', { text: 'Route and profile comparisons: ' + d.profilesChecked + ' checked, ' + d.profilesBlocked + ' blocked.' }));
      [['Capture', d.captureFailures], ['Replay', d.replayFailures]].forEach(function(group) {
        group[1].forEach(function(f) {
          root.appendChild(el('p', { className: 'notice', text: group[0] + ': ' + f.reason + ' (' + f.count + ')' + (f.examples.length ? ' · ' + f.examples.join(', ') : '') }));
        });
      });
    }
    if (m.coverage && m.coverage.routeLimitReached) {
      root.appendChild(el('p', { className: 'notice', text: 'Route limit reached. Some discovered pages were left out. Increase --max-routes to include more.' }));
    }
    if (m.coverage && m.coverage.incompleteScrolls.length) {
      var sweeps = m.coverage.incompleteScrolls;
      var examples = sweeps.slice(0, 5).map(function(s) {
        return s.routeSlug + ':' + s.viewport + ' (' + s.steps + (s.steps === 1 ? ' step)' : ' steps)');
      });
      root.appendChild(el('p', { className: 'notice', text: 'Incomplete document scrolls or timed-out requests: ' + examples.join(', ') +
        (sweeps.length > 5 ? ' and ' + (sweeps.length - 5) + ' more' : '') + '. Increase --max-scroll-steps to load more content.' }));
    }
    if (m.coverage && m.coverage.incompleteEmbedded && m.coverage.incompleteEmbedded.length) {
      root.appendChild(el('p', { className: 'notice', text: 'Partial embedded content: ' + m.coverage.incompleteEmbedded.slice(0, 5).map(function(e) {
        return e.routeSlug + ':' + e.viewport + ' (' + e.inaccessibleFrames + ' inaccessible frames, ' + e.omittedRoots + ' omitted roots, ' + e.truncated + ' truncated)';
      }).join(', ') + '. Check coverage.incompleteEmbedded in manifest.json.' }));
    }
    if (m.coverage && m.coverage.incompletePanels && m.coverage.incompletePanels.length) {
      var panels = m.coverage.incompletePanels;
      root.appendChild(el('p', { className: 'notice', text: 'Incomplete panel scrolls: ' + panels.slice(0, 5).map(function(p) {
        return p.routeSlug + ':' + p.viewport + ' (' + p.count + ')';
      }).join(', ') + '. Check coverage.incompletePanels in manifest.json.' }));
    }
    if (r) {
      (r.captureIssues || []).forEach(function(issue) { root.appendChild(el('p', { className: 'notice', text: issue })); });
      if (r.failedAssetIds && r.failedAssetIds.length) root.appendChild(el('p', { className: 'notice', text: 'Invalid blobs: ' + r.failedAssetIds.join(', ') }));
    }

    if (sec.findingCount > 0) {
      var rows = sec.findings.map(function(f) {
        return el('tr', null, [el('td', { text: f.rule }), el('td', { text: f.redactedPreview }), el('td', { text: f.source })]);
      });
      root.appendChild(el('div', { className: 'card section' }, [
        el('h3', { text: 'Redacted Secret Scan Findings' }),
        el('table', null, [el('thead', null, [el('tr', null, [el('th', { text: 'Rule' }), el('th', { text: 'Preview' }), el('th', { text: 'Source' })])]), el('tbody', null, rows)])
      ]));
    }

    if (trials.length > 0) {
      var tRows = trials.map(function(t) {
        return el('tr', null, [el('td', { text: t.gate }), el('td', { text: t.test }), el('td', { text: t.result }), el('td', { text: t.next })]);
      });
      root.appendChild(el('div', { className: 'card section' }, [
        el('h3', { text: 'Trial Log (_tools/trials.jsonl)' }),
        el('table', null, [el('thead', null, [el('tr', null, [el('th', { text: 'Gate' }), el('th', { text: 'Test' }), el('th', { text: 'Result' }), el('th', { text: 'Next' })])]), el('tbody', null, tRows)])
      ]));
    }
  }

  function renderRoutes(root) {
    var routes = state.summary.manifest.routes;
    var interactionsBySlug = state.summary.interactionsBySlug || {};
    if (!routes.length) {
      root.appendChild(el('p', { className: 'muted', text: 'No routes captured.' }));
      return;
    }
    routes.forEach(function(rt) {
      var ints = interactionsBySlug[rt.slug] || [];
      var intRows = ints.map(function(it) {
        var sd = it.stateDiff || {};
        var added = (sd.addedText || []).join(' | ');
        var delta = 'url:' + Boolean(sd.urlChanged) + ' exp:' + (sd.expandedDelta || 0) + ' sel:' + (sd.selectedDelta || 0);
        return el('tr', null, [
          el('td', { text: it.viewport || 'Primary' }),
          el('td', { text: (it.action || 'click') + ' · ' + it.label }),
          el('td', null, [it.beforeScreenshot && el('a', { href: fileUrl(it.beforeScreenshot), text: 'Before' }),
            it.screenshot && el('a', { href: fileUrl(it.screenshot), text: 'After', style: 'margin-left:8px' })].filter(Boolean)),
          el('td', { text: delta }),
          el('td', { text: added || '-' }),
          el('td', { text: (it.triggeredUrls || []).join(', ') || '-' })
        ]);
      });
      root.appendChild(el('div', { className: 'card section' }, [
        el('h3', { text: rt.slug + ' (' + rt.hydrationKind + ')' }),
        el('div', { className: 'muted', style: 'margin-bottom:10px', text: rt.url }),
        ints.length
          ? el('table', null, [
              el('thead', null, [el('tr', null, [el('th', { text: 'Profile' }), el('th', { text: 'Action' }), el('th', { text: 'Screenshots' }), el('th', { text: 'State Delta' }), el('th', { text: 'Added Text' }), el('th', { text: 'Triggered URLs' })])]),
              el('tbody', null, intRows)
            ])
          : el('p', { className: 'muted', text: 'No interactive state diffs recorded.' })
      ]));
    });
  }

  function renderCompare(root) {
    var routes = state.summary.manifest.routes;
    var results = (state.summary.results && state.summary.results.results) || [];
    var byKey = {};
    results.forEach(function(r) { byKey[r.viewport] = r; });

    routes.forEach(function(rt) {
      Object.keys(rt.screenshots || {}).filter(function(k) { return k.endsWith('_above'); }).forEach(function(shotKey) {
        var vpName = shotKey.replace(/_above$/, '');
        var res = byKey[rt.slug + ':' + vpName];
        var headerChildren = [el('h3', { text: rt.slug + ' : ' + vpName })];
        var coverage = state.summary.manifest.coverage;
        var blocked = coverage && (coverage.accessBlocks || []).find(function(b) { return b.routeSlug === rt.slug && b.viewport === vpName; });
        if (blocked) headerChildren.push(el('p', { className: 'notice', text: blocked.reason + ': comparison skipped. Screenshot shows the access prompt.' }));
        var profile = state.summary.manifest.viewports.find(function(v){ return v.name === vpName; });
        if (profile) headerChildren.push(el('p', { className: 'muted', text: [profile.width + ' × ' + profile.height, profile.deviceScaleFactor + 'x', profile.locale, profile.colorScheme, profile.reducedMotion === 'reduce' && 'Reduced motion'].filter(Boolean).join(' · ') }));
        if (res) {
          headerChildren.push(statusBadge(res.status));
          var score = res.pixelMismatchRatio == null ? 'No images compared' : 'Mismatch: ' + (res.pixelMismatchRatio * 100).toFixed(3) + '% | SSIM: ' + res.ssim + ' | Max box shift: ' + res.maxBoxShiftPx + 'px';
          headerChildren.push(el('div', { className: 'muted', style: 'margin-top:6px', text: score + ' | Reloads: ' + res.reloadsPassed + '/' + res.reloadsTotal + ' | External blocked: ' + res.externalRequestsBlocked.length }));
        }
        ((res && res.attempts) || []).forEach(function(attempt) {
          if (attempt.failures.length) headerChildren.push(el('p', { className: 'notice', text: 'Load ' + attempt.load + ': ' + attempt.failures.join(' · ') }));
        });
        ['above', 'full'].forEach(function(kind) {
          var baseline = rt.screenshots[vpName + '_' + kind];
          if (!baseline) return;
          var label = kind === 'above' ? 'Viewport' : 'Full page';
          var diff = res && (res.diffPaths ? res.diffPaths[kind] : kind === 'above' && res.diffImagePath);
          var pair = [el('div', { className: 'img-frame' }, [el('div', { className: 'muted', text: label + ' baseline' }), el('img', { src: fileUrl(baseline), alt: label + ' baseline ' + rt.slug + ' ' + vpName })])];
          if (diff) pair.push(el('div', { className: 'img-frame' }, [el('div', { className: 'muted', text: label + ' difference' }), el('img', { src: fileUrl(diff), alt: label + ' difference ' + rt.slug + ' ' + vpName })]));
          headerChildren.push(el('div', { className: 'compare-pair' }, pair));
        });
        ((res && res.attempts) || []).forEach(function(attempt) {
          function showState(image, prefix) {
            if (attempt.load !== 1 && !image.diffPath) return;
            var label = 'Load ' + attempt.load + ' · ' + prefix + image.label;
            var pair = [el('div', { className: 'img-frame' }, [el('img', { loading: 'lazy', src: fileUrl(image.baseline), alt: label + ' baseline' })])];
            if (image.diffPath) pair.push(el('div', { className: 'img-frame' }, [el('img', { loading: 'lazy', src: fileUrl(image.diffPath), alt: label + ' difference' })]));
            headerChildren.push(el('details', null, [el('summary', { text: label + ' · ' + (100 * image.metrics.mismatchRatio).toFixed(3) + '% mismatch' }), el('div', { className: 'compare-pair' }, pair)]));
          }
          (attempt.scrollImages || []).forEach(function(image) { showState(image, ''); });
          (attempt.panelImages || []).forEach(function(image) { showState(image, ''); });
          (attempt.interactionImages || []).forEach(function(image) { showState(image, 'After '); });
        });
        root.appendChild(el('div', { className: 'card section' }, headerChildren));
      });
    });
  }

  function renderTokens(root) {
    var t = state.summary.tokens || { colors: [], fontFamilies: [], fontSizes: [], borderRadii: [], boxShadows: [] };
    var svgs = (state.summary.assetsMap && state.summary.assetsMap.svgs) || [];

    var swatchNodes = (t.colors || []).map(function(c) {
      return el('div', { className: 'swatch' }, [
        el('div', { className: 'swatch-color', style: 'background:' + c.hex }),
        el('div', { className: 'swatch-meta' }, [el('div', { text: c.hex + ' (x' + c.count + ')' }), el('div', { className: 'muted', text: (c.roles || []).join(', ') })])
      ]);
    });
    root.appendChild(el('div', { className: 'card section' }, [el('h3', { text: 'Clustered Palette (' + swatchNodes.length + ')' }), el('div', { className: 'swatches' }, swatchNodes)]));

    root.appendChild(el('div', { className: 'card section' }, [
      el('h3', { text: 'Typography & Shape Scales' }),
      el('div', { className: 'muted', text: 'Fonts: ' + ((t.fontFamilies || []).map(function(x){ return x.value + ' (' + x.count + ')'; }).join(' | ') || 'none') }),
      el('div', { className: 'muted', text: 'Sizes: ' + ((t.fontSizes || []).map(function(x){ return x.value; }).join(', ') || 'none') }),
      el('div', { className: 'muted', text: 'Radii: ' + ((t.borderRadii || []).map(function(x){ return x.value; }).join(', ') || 'none') }),
    ]));

    var svgNodes = svgs.map(function(s) {
      return el('div', { className: 'svg-card' }, [
        el('img', { src: fileUrl(s.path), alt: s.ref }),
        el('small', { text: s.ref })
      ]);
    });
    root.appendChild(el('div', { className: 'card section' }, [el('h3', { text: 'Deduplicated SVGs (' + svgNodes.length + ', sandboxed <img>)' }), el('div', { className: 'svg-grid' }, svgNodes)]));
  }

  function loadCodeFile(relPath) {
    state.selectedFile = relPath;
    state.fileContent = 'Loading...';
    render();
    fetch(fileUrl(relPath))
      .then(function(r) { return r.ok ? r.text() : Promise.reject(new Error('HTTP ' + r.status)); })
      .then(function(text) { state.fileContent = text; render(); })
      .catch(function(err) { state.fileContent = 'Failed to load: ' + err.message; render(); });
  }

  function renderCode(root) {
    var files = (state.codeIndex && state.codeIndex.files) || [];
    var list = el('div', { className: 'file-list' }, files.map(function(f) {
      return el('button', {
        className: 'file-btn' + (state.selectedFile === f.path ? ' active' : ''),
        text: '[' + f.tier + '] ' + f.path,
        onclick: function() { loadCodeFile(f.path); }
      });
    }));
    var viewer = el('pre', { text: state.selectedFile ? state.fileContent : 'Select a file to inspect safely as plain text.' });
    root.appendChild(el('div', { className: 'card' }, [
      el('h3', { text: 'Unbundled & Clean Code (' + files.length + ' files)' }),
      el('div', { className: 'split' }, [list, viewer])
    ]));
  }

  function renderPreview(root) {
    var notes = [el('div', { className: 'notice', text: 'Isolated preview iframe runs on separate origin ' + RUNNER_ORIGIN + ' (strict offline CSP, cannot access gallery storage or APIs).' })];
    if (REPLAY_ORIGIN) {
      notes.push(el('p', { className: 'muted', text: 'Configured offline replay proxy: ' + REPLAY_ORIGIN }));
    }
    root.appendChild(el('div', { className: 'card' }, notes.concat([
      el('h3', { text: 'Separate-Origin Sandbox Runner (' + RUNNER_ORIGIN + ')' }),
      el('iframe', { className: 'runner', sandbox: 'allow-scripts', src: RUNNER_ORIGIN, title: 'Isolated component preview runner' })
    ])));
  }

  function render() {
    var buttons = document.querySelectorAll('#nav button');
    buttons.forEach(function(b) { b.className = b.getAttribute('data-tab') === state.activeTab ? 'active' : ''; });
    var root = document.getElementById('app');
    root.innerHTML = '';
    if (!state.summary) {
      root.appendChild(el('p', { className: 'muted', text: 'Loading...' }));
      return;
    }
    if (state.activeTab === 'overview') renderOverview(root);
    else if (state.activeTab === 'routes') renderRoutes(root);
    else if (state.activeTab === 'compare') renderCompare(root);
    else if (state.activeTab === 'tokens') renderTokens(root);
    else if (state.activeTab === 'code') renderCode(root);
    else if (state.activeTab === 'preview') renderPreview(root);
  }

  document.querySelectorAll('#nav button').forEach(function(b) {
    b.addEventListener('click', function() { setTab(b.getAttribute('data-tab')); });
  });

  var initialHash = location.hash.replace(/^#\\//, '');
  if (['overview', 'routes', 'compare', 'tokens', 'code', 'preview'].indexOf(initialHash) !== -1) {
    state.activeTab = initialHash;
  }

  Promise.all([
    fetch('/api/summary').then(function(r) { return r.json(); }),
    fetch('/api/code-index').then(function(r) { return r.json(); })
  ]).then(function(res) {
    state.summary = res[0];
    state.codeIndex = res[1];
    render();
  }).catch(function(err) {
    var root = document.getElementById('app');
    root.textContent = 'Failed to load gallery data: ' + err.message;
  });
})();
</script>
</body>
</html>`;
}
