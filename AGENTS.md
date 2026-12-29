# Agent Browser Workspace Rules (Obscura)

This directory wraps the upstream Obscura repository at `obscura/`
(`https://github.com/h4ckf0r0day/obscura`). `d:\Agent Browser` itself is not a
git repository; run git, cargo, and repo-relative commands inside `obscura/`.

Read `obscura/AGENTS.md` before changing engine code, and activate:
- `obscura` skill for operating Obscura (CLI, CDP, MCP, stealth, visual checks).
- `obscura-dev` skill for building, testing, extending, rendering checks, and PR gates.

## Hard Engine Invariants

- **Use `cargo nextest`, never `cargo test`.** Obscura holds one V8 isolate per
  process; runtime tests require nextest process isolation. Run render and
  performance checks in `--release`.
- **Do not remove crash/hang guards**: V8 termination watchdog (`arm_watchdog` /
  `disarm_watchdog` in `crates/obscura-js/src/runtime.rs`), CLI hard deadline,
  `panic = "unwind"` in `[profile.release]`, `catch_unwind` around `op_dom` (and
  no panics unwinding into V8 from new ops), and `tree.rs` cyclic reparenting
  guards plus `descendants()` length cap.
- **SSRF gate**: Loopback, RFC1918, CGNAT, and link-local addresses are blocked
  by default (`crates/obscura-ssrf/src/lib.rs`). Use `--allow-private-network`
  or `OBSCURA_ALLOW_PRIVATE_NETWORK=1` for local targets. Keep `Continue` URL
  rewrites in `op_fetch_url` behind `validate_fetch_url`.
- **CDP/JS gotchas**:
  - Keep `canAccessOpener` in every `TargetInfo` payload (strict clients panic without it).
  - Wrap multi-statement `--eval` starting with `const` in an IIFE:
    `(function(){ ...; return result; })()`.
  - If JS behavior disagrees with `crates/obscura-js/js/bootstrap.js`, check for
    a stale embedded `OBSCURA_SNAPSHOT.bin` before editing engine code.
  - When touching DOM mutation methods (`insertBefore`, `replaceChild`), verify
    `before()`, `after()`, `replaceWith()`, and `replaceChild()` on connected elements.
- **No hostname-specific rendering logic**: fix layout, style, or paint rules
  generally, never per site.
- **Repo hygiene**:
  - Do not bulk-run `cargo fmt` (the tree is not rustfmt-clean). Match surrounding style.
  - Do not edit, link, stage, or commit git-ignored handover notes or generated
    screenshots/reports. Put render outputs in a disposable temp directory outside `obscura/`.
  - Keep commits, PRs, and comments short and factual: `type(scope): summary`,
    no em dashes, no `Co-Authored-By`, no AI filler.

## Windows Host Notes

- Commands in `obscura/` docs use Unix syntax (`VAR=val ./target/release/obscura`).
  In Windows PowerShell 5.1, set env vars with `$env:VAR='val'; ...`, invoke
  `.\target\release\obscura.exe`, and chain with `;` rather than `&&`.
- `obscura.exe` is not prebuilt here, and `cargo-nextest` / `cargo-deny` are not
  installed. Install `cargo-nextest` before running Rust runtime tests.
- `python` (3.14) and `node` are available; `python3` and `bash` point to
  WindowsApps stubs.
- `OBSCURA_PROXY` / `--proxy` is required for proxies (`HTTP_PROXY`, `HTTPS_PROXY`,
  and `NO_PROXY` are ignored).
