---
name: obscura-dev
description: >-
  Build, test, extend, benchmark, and validate the Obscura Rust/V8 headless browser
  repository at obscura/. Use when compiling Obscura build variants, running
  cargo-nextest suites, regenerating the V8 snapshot, adding CDP methods or Web
  APIs, running render-repros or the 33-stage obstacle course, or checking PR/CI
  policy gates on Windows.
---

# Obscura Development Runbook

Working directory for all commands below: `d:\Agent Browser\obscura`.

## Local Windows Toolchain Status

Verified at setup time (re-check if tools were installed later):
- Installed: `cargo` / `rustc` (MSVC 1.100), `cmake`, `clang` (LLVM), `python` (3.14), `node`.
- Not on `PATH`: `obscura.exe` (not yet built), `cargo-nextest`, `cargo-deny`, `dumpbin` (locate via `vswhere.exe` per `scripts/ci/package_windows.ps1`).
- Unset: `LIBCLANG_PATH` (set it if `bindgen` cannot locate `libclang` during `--features stealth` builds).
- Stubs: `python3` and `bash` resolve to WindowsApps shims. Prefer `python` for Python scripts and verify whether WSL/Git Bash is available before running `.sh` harnesses.

## Build Variants

First compile builds V8 from source (~5 minutes, several GB disk). Keep `CARGO_INCREMENTAL=0` and `CARGO_BUILD_JOBS=2` for clean/release builds. PowerShell 5.1 syntax:

```powershell
# Rendering (default release config)
$env:CARGO_INCREMENTAL='0'; $env:CARGO_BUILD_JOBS='2'
cargo build --release -p obscura-cli --bins --features render

# Rendering + stealth (wreq/BoringSSL, requires cmake + clang/libclang)
cargo build --release -p obscura-cli --bins --features render,stealth

# No rendering (minimal DOM/JS/net/CDP)
cargo build --release -p obscura-cli --bins --no-default-features
cargo build --release -p obscura-cli --bins --no-default-features --features stealth
```

- Scope iterative compiles to one crate (`cargo build -p obscura-cli`) instead of a bare workspace build.
- If vendored OpenSSL hits an AVX-512 assembler error, set `$env:OPENSSL_NO_VENDOR='1'`.
- Keep all four variants building when modifying feature gates or shared code.
- If `bootstrap.js` behavior appears stale due to a cached V8 snapshot (`OBSCURA_SNAPSHOT.bin`), run:
  `(Get-Item crates\obscura-js\js\bootstrap.js).LastWriteTime = Get-Date`
  and rebuild the exact feature configuration (do not copy snapshots across revisions/features).
- Experimental WebDriver endpoint uses `--features webdriver` (separate from default).

## Testing (`cargo nextest` only)

Never run `cargo test` for runtime suites (one V8 isolate per process).

```powershell
# Crate-scoped release run
cargo nextest run --release --features render -p <crate>

# Full render suite
cargo nextest run --release --features render --no-fail-fast

# Single CDP integration test module (all CDP tests share one binary)
cargo nextest run --release --features render -p obscura-cdp --test integration -E 'test(page_frame_contract::)'

# Fast incremental obscura-js feedback loop (NOT for benchmarks)
Remove-Item Env:CARGO_INCREMENTAL -ErrorAction SilentlyContinue
$env:CARGO_BUILD_JOBS='2'
cargo test-js -E 'test(classic_script_url_is_dynamic_import_referrer)'
```

Additional CI suites when touching shared, stealth, or feature-gated code:

```powershell
# Stealth transport (loopback gzip fixture opts into private network alone)
cargo nextest run --release -p obscura-net --features stealth --no-fail-fast -- --skip stealth_client_decodes_gzip_response
$env:OBSCURA_ALLOW_PRIVATE_NETWORK='1'
cargo nextest run --release -p obscura-net --features stealth stealth_client_decodes_gzip_response --no-fail-fast

# No-render workspace check (`obscura` requires its default `api` feature)
cargo nextest run --release -p obscura --no-fail-fast
cargo nextest run --release --workspace --exclude obscura --exclude obscura-render --no-default-features --no-fail-fast
cargo check --release -p obscura-render --no-default-features

# CI helper unit tests
python -m unittest discover -s scripts/ci -p 'test_*.py' -v
```

Avoid `cargo clean` unless intentionally repairing a broken V8 cache (see `.github/workflows/ci.yml`).

## Adding a CDP Method or Web API

Follow [docs/Adding-a-CDP-method-or-Web-API.md](../../../obscura/docs/Adding-a-CDP-method-or-Web-API.md):

1. **CDP method**:
   - Add handler under `crates/obscura-cdp/src/domains/<domain>.rs`.
   - Export in `crates/obscura-cdp/src/domains/mod.rs`.
   - Add match arm in `crates/obscura-cdp/src/dispatch.rs`.
   - Add test file `crates/obscura-cdp/tests/<name>.rs` **and register `<name>` in `integration_tests!` inside `crates/obscura-cdp/tests/integration.rs`** (a guard test fails if omitted).
   - Run `cargo nextest run --release --features render -p obscura-cdp --test integration -E 'test(<name>::)'`.
2. **Web API**:
   - Add panic-safe `#[op2]` in `crates/obscura-js/src/ops.rs` and register it in `build_extension()`.
   - Keep DOM mutations inside `op_dom` rather than adding new DOM ops.
   - Add a thin JS shim in `crates/obscura-js/js/bootstrap.js` validating inputs before calling `__obscuraCore.ops.*` (never expose `__obscuraCore` to page scripts).

## Rendering Verification & Obstacle Course

- **Obstacle course (33/33 required)**: clone companion repo alongside `obscura/`:
  `git clone https://github.com/h4ckf0r0day/obscura-benchmark.git ..\obscura-benchmark`
  Pinned CI commit in `.github/workflows/ci.yml`: `2d08d9a8e860e423b47209434a9fba9c75e6eee6`.
  Run from `obscura/`:
  ```powershell
  $env:OBSCURA_BIN="$PWD\target\release\obscura.exe"
  python ..\obscura-benchmark\obstacle-course\run.py --runs 1 --warmup 0
  ```
- **Render fixtures** (require Bash + Python + Chromium when paired; output dir must be outside repo and not pre-exist for `representative-suite`):
  `render-repros/run.sh <temp-dir>/fixtures`
  `render-repros/representative-suite/run.sh <temp-dir>/top`
  `render-repros/representative-suite/run.sh <temp-dir>/bottom bottom`
- Verify both navigations succeeded and images are nonblank before interpreting pixel deltas. Check resource completion, geometry, wrapping, edges, clipping, and fixed/sticky behavior.
- Performance benchmarks must compare interleaved identical release builds with matched inputs (noise floor ~±10%).

## PR & CI Policy Checklist (`scripts/ci/pr_policy.py` & `deny.toml`)

- Never commit `.dll`, `.dylib`, `.exe`, `.o`, `.obj`, `.pyc`, `.so`, `target/`, or `__pycache__/`.
- No symlinks in `.github/` or `scripts/ci/`.
- No new `vendor/` roots without explicit maintainer handling (only `vendor/wreq-util` at `a72b11d7aca7750af2e30f09791e239ca6585536` is pre-approved; `taffy`, `cosmic-text`, and `wreq-util` are workspace-excluded).
- Pin GitHub Actions to full 40-char commit SHAs and container actions to `sha256:` digests. Do not add `pull_request_target`, `workflow_run`, or untrusted metadata interpolation.
- Runtime changes should include focused tests; `obscura-render` changes should include a deterministic fixture in `render-repros/` or `crates/obscura-render/tests/`.
- Dependency check (when `cargo-deny` is installed): `cargo deny --all-features check --config deny.toml advisories bans licenses sources`.
- Before declaring a candidate done: focused nextest + full render nextest + exact CLI release build + 33/33 obstacle course (+ render fixtures for render changes; + `--stealth` re-test for stealth changes).
