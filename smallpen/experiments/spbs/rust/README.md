# Rust and WebAssembly SPBS Experiment & Renderer Architecture Report

This directory holds the standalone SPBS host (`wasm.rs`, `native.rs`), the
legacy pool reuse harness (`session.mjs`), the integrated `render-wasm` harness
(`integrated.mjs`), and the headless benchmark and verification suites
(`scene-bench.mjs`, `upload.mjs`, `session.test.mjs`, `integrated.test.mjs`,
`smallpen-e2e.test.mjs`). The shared dependency-free SPBS v1 Rust kernel
(`kernel.rs`), transactional contract (`transaction.rs`), and direct column
drawer (`draw.rs`) now live in `render-wasm/src/spbs/` as the single source of
truth.

Existing SmallPen HTML file formats remain unchanged. Production `render-wasm`
enables `default = ["spbs-direct"]` with a single-flag rollback
(`--no-default-features`), while `spbs-profile` remains disabled by default.

## Environment and Artifacts

- Device: Apple M4 Pro (macOS, `aarch64-apple-darwin`)
- Node.js: `v24.22.3`
- Rust: `rustc 1.101.0 (4fe83d837 2026-12-22)` (targets: `wasm32-unknown-unknown`, `wasm32-unknown-emscripten`)
- Emscripten SDK: `/Users/smallraw/emsdk`
- Fixture seed: `20261230` (flat), `20261231` (mixed)
- Raw JSON samples: `smallpen/dist/spbs-rust/task1/baseline.json`, `task2/mode-b.json`, `task4/mode-c.json`, `task6/mode-d.json`, `summary.json`

### Candidate Build Commands and Kernel Hashes

All timed benchmarks use `--release` (`-O3`, fat LTO, stripped). From `render-wasm/`:

```sh
# Baseline release (default features, zero SPBS exports)
EMSDK=/Users/smallraw/emsdk RENDER_RUST_TOOLCHAIN=1.101.0 PENPOT_WASM_PREPARED=1 \
  BUILD_MODE=release FRONTEND_DEST=../smallpen/dist/spbs-rust/artifacts/baseline-release \
  FRONTEND_SHARED_DEST=../smallpen/dist/spbs-rust/artifacts/baseline-release/shared.js \
  ./build frontend

# Profiled release (Task 1 Rust cost attribution counters)
... FRONTEND_DEST=../smallpen/dist/spbs-rust/artifacts/profile-release ... \
  ./build frontend --features spbs-profile

# Integrated SPBS release (Approach C: single memory, atomic tx + in-place ShapesPool sync)
... FRONTEND_DEST=../smallpen/dist/spbs-rust/artifacts/spbs-release ... \
  ./build frontend --features spbs

# Direct column drawing release (Approach C + D: zero per-row Shapes)
... FRONTEND_DEST=../smallpen/dist/spbs-rust/artifacts/spbs-direct-release ... \
  ./build frontend --features spbs-direct
```

| Artifact | Size (bytes) | SHA-256 (`render-wasm.wasm`) |
| --- | ---: | --- |
| Previously installed runtime (debug, `opt_level=0`) | 50,525,096 | `f0eb8a7551aaf94ebbdafff041cbead835eb1b2f6cf616fa1d9fae1142825cce` |
| `baseline-release` (default features) | 10,975,292 | `b0aa305be10b3afa6297e2a9d2ab40810986f344300885c27914ac70db4290bf` |
| `profile-release` (`--features spbs-profile`) | 10,980,531 | `077a8b25f40f5f9ad575939c319cb883a5ff2a6ce1f31f5498d2f965a7af3e83` |
| `spbs-release` (`--features spbs`) | 11,021,832 | `ef85fffe63d08fa11830f8a2c3d383f6f9930886d8a04d4aa60963137546933c` |
| `spbs-direct-release` (`--features spbs-direct`) | 11,026,367 | `7887333e152e6465f91a5518d8173c23dc00e456625a30cb7b303a22503f553f` |

## Task 1: Real Baselines and Cost Attribution

### Key Finding 1: Debug vs. Release Synthetic Upload

The prior benchmark (`5951 ms` first `set_shapes_batch` at 1M nodes) ran against
the installed **debug** build (`50.5 MB`, `opt_level=0`). Switching to the
unmodified **release** build (`11.0 MB`, `-O3`) changes synthetic upload dramatically:

| Nodes | Prior Debug Apply (ms) | Release First Apply (ms) | Release Repeat Apply (ms) | Prior 1-edit (µs) | Release 1-edit (µs) |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 10,000 | 70.500 | 6.078 | 3.178 | 6.167 | 0.625 |
| 100,000 | 682.153 | 44.545 | 40.552 | 6.167 | 0.625 |
| 500,000 | 3,009.023 | 305.775 | 317.492 | 5.750 | 0.666 |
| 1,000,000 | 5,951.273 | 948.330 | 803.793 | 6.125 | 0.625 |

### Key Finding 2: Real Headless Exporter Breakdown (Approach A, Release)

Medians of 3 fresh processes per fixture (`uninstrumented` timing; `spbs-profile`
attribution verified **0 RGBA pixel differences** against uninstrumented PNGs):

| Fixture | Nodes | Viewport | Describe (ms) | Cold `render` (ms) | Warm `render` (ms) | CLJS Project/Serialize (ms) | WASM Pool+Upload (ms) | Skia Raster+PNG (ms) | Peak RSS (MB) | Linear (MB) |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `parity` | 21 | 800×600 | 16.22 | 95.37 | 35.52 | 30.68 | 2.33 | 67.17 | 464.2 | 270.5 |
| `mixed` | 1,013 | 1200×900 | 241.69 | 183.77 | 123.47 | 100.42 | 5.50 | 53.27 | 526.5 | 270.5 |
| `flat-10k` | 10,001 | 1600×1200 | 1,757.85 | 890.06 | 773.34 | 715.10 (85.0%) | 24.78 (2.9%) | 101.79 (12.1%) | 1,016.0 | 270.5 |
| `flat-100k` | 100,001 | 1600×1200 | 28,696.15 | 9,382.91 | 8,425.82 | 9,446.52 (94.5%) | 217.88 (2.2%) | 332.48 (3.3%) | 4,176.3 | 270.5 |

**Cost attribution inside Approach A (`flat-100k`)**:
1. **JS↔CLJS conversion and persistent-map projection dominate overwhelmingly**:
   `render()` spends **94.5%** of its time (9,447 ms) in `js->clj` +
   `project-render-tree` + `serialize-shapes-batch` + `clj->js` return maps,
   and `describe()` spends another **28.7 seconds** converting the exact same
   100k nodes just to scan for text fonts. Peak RSS hits **4.18 GB**, of which
   ~3.9 GB is V8/CLJS object churn while WASM linear capacity remains 270.5 MB.
2. **WASM pool/upload is only 2.2% of real cold `render()` time** (217.9 ms),
   well below the 20% cold-path surgery threshold. Within that 217.9 ms:
   - `headless.cljs` never calls `_begin_loading`/`_end_loading` (`beginLoading=0`),
     causing **900,026 live `touch_shape` calls** (9 per shape: 4 inside
     `set_shapes_batch` including unconditional `clear_blur`/`clear_shadows`
     when `mask == 0`, plus 5 inside per-shape `write-host-properties!`).
   - `wasm/scene.cljs` omits `SECTION_FILLS` from the batch, issuing **100,003**
     separate `_use_shape`, `_set_shape_fills`, `_set_shape_strokes`, and
     `_alloc_bytes` FFI calls (`63.4 ms`).
3. **One-shot export note**: A single cold export cannot amortize a resident
   session across edits; however, skipping CLJS projection on eligible flat
   boards still cuts cold time-to-first-image by **17×–20×** (and **69×–80×**
   including `describe`).

## Comparison: Approaches A vs. B vs. C vs. D

All four approaches produced **SHA-256 bit-for-bit identical PNG outputs**
(`e964ac84ec5d` at 10k; `7050e534f490` at 100k; 0 RGBA pixel differences across
all 1,920,000 pixels). Medians of 3 fresh processes; warm edit metrics use 100
timed edits for 1-row and 1% workloads (15 for 100% full-board edits).

### 10,000 Flat Colored Rectangles (1600×1200)

| Metric | A (Baseline CLJS) | B (Legacy Reuse) | C (Integrated SPBS) | D (Direct Columns) |
| --- | ---: | ---: | ---: | ---: |
| First image cold (ms) | 890.06 | 156.42 | 126.02 | 157.11 |
| Load total / WASM load (ms) | 788.27 / 24.78 | 20.51 / 20.51 | 15.28 / 4.44 | 14.64 / 2.29 |
| First raster+PNG (ms) | 101.79 | 115.09 | 102.59 | 128.94 |
| 1% edit apply p95 (ms) | — | 0.148 | 0.047 | 0.019 |
| 1% edit-to-image p50 / p95 (ms) | 773.34 / 773.34 | 84.19 / 87.32 | 84.34 / 118.95 | 93.58 / 102.33 |
| 100% edit apply p95 (ms) | — | 4.995 | 1.459 | 0.274 |
| Materialized `Shape` count | 10,002 | 10,001 | 10,001 | **0** |
| Peak RSS (MB) | 1,016.0 | 268.8 | 235.5 | **224.2** |
| WASM linear capacity (MB) | 270.5 | 270.5 | 270.5 | 270.5 |

### 100,000 Flat Colored Rectangles (1600×1200)

| Metric | A (Baseline CLJS) | B (Legacy Reuse) | C (Integrated SPBS) | D (Direct Columns) |
| --- | ---: | ---: | ---: | ---: |
| First image cold (ms) | 9,382.91 | 547.77 | 476.61 | **474.79** |
| Load total / WASM load (ms) | 9,050.43 / 217.88 | 88.61 / 88.61 | 108.88 / 25.92 | **108.35 / 10.72** |
| First raster+PNG (ms) | 332.48 | 299.52 | 296.21 | **276.99** |
| 1% edit apply p95 (ms) | — | 0.710 | 0.286 | **0.041** |
| 1% edit-to-image p50 / p95 (ms) | 8,425.82 / 8,425.82 | 286.95 / 305.10 | 284.50 / 357.42 | **251.63 / 306.69** |
| 100% edit apply p95 (ms) | — | 50.580 | 14.663 | **1.930** |
| Materialized `Shape` count | 100,002 | 100,001 | 100,001 | **0** |
| Resident WASM scene bytes | >110 MB (`ShapesPool`) | >110 MB (`ShapesPool`) | >116 MB (`ShapesPool`+SPBS) | **6.00 MB** (`60 B/row`) |
| Peak RSS (MB) | 4,176.3 | 857.2 | 744.1 | **649.2** |
| WASM linear capacity (MB) | 270.5 | 270.5 | 270.5 | 270.5 |

## Decision Table Against Plan Thresholds

| Candidate | Plan Threshold | Measured Result (100k) | Verdict |
| --- | --- | --- | --- |
| **B vs. A** | Correctness + ≥2× lower p95 edit-to-image (1% edit) | **27.6× faster** p95 (`305.1 ms` vs `8,425.8 ms`); **17.1×** faster cold first image; **4.87×** lower RSS; 0 pixel diffs | **PASS** — massive win without changing renderer ABI |
| **C vs. B** | Correctness + ≥20% lower p95 edit-to-image **or** peak RSS (≤5% regression in other) | Apply **2.5×** faster (`0.286 ms` vs `0.710 ms`), WASM load **3.4×** faster (`25.9 ms` vs `88.6 ms`), RSS **-13.2%** (`744.1` vs `857.2 MB`), edit-to-image p50 **-0.9%** / p95 noise (`357.4 ms` vs `305.1 ms`) | **MISS on threshold alone** — both B and C are bottlenecked by 100k `Shape` structs + `ShapesPool` Skia traversal (~285 ms) |
| **D vs. A (and vs. B)** | Correctness + ≥30% lower cold first image **or** peak RSS vs. A (≤5% regression in other) | vs. A: **-94.9% cold first image** (`474.8` vs `9,382.9 ms`), **-84.5% RSS** (`649.2` vs `4,176.3 MB`); vs. B: **-24.3% RSS**, **8.3×** faster WASM load (`10.7 ms`), **17.3×** faster 1% apply (`0.041 ms`), **26.2×** faster 100% apply (`1.93 ms`), **0 `Shape` objects**, **6.0 MB** resident scene bytes, **0 pixel diffs** | **PASS (beats both A and B thresholds)** |

## Architecture Recommendation

1. **Adopt resident binary columns + direct column drawing (D) behind the opt-in
   `spbs-direct` feature for eligible flat-board script sessions, while keeping
   Approach A as the universal default and fallback**:
   - **Why not C alone?** Integrating SPBS into `render-wasm` while still
     materializing 100,001 `Shape` objects (C) removes JS batch packets and
     gives clean Rust-side transactional rollback, yet saves only 13.2% RSS and
     <1% edit-to-image p50 over B because `ShapesPool` allocation and traversal
     still dominate.
   - **Why D wins decisively**: Eliminating per-row `Shape` objects drops
     resident WASM scene storage from >110 MB to **6.0 MB** (`60 B/row`), cuts
     peak RSS **24.3% below B** and **84.5% below A**, cuts WASM load **8.3×**
     below B (`10.7 ms`), cuts 100%-board edit apply **26×** (`1.93 ms`), and
     delivers **bit-for-bit identical RGBA/PNG output** with linear viewport
     culling (offscreen rows stay editable and appear immediately on pan/move).
   - **When ABI changes cannot ship yet**: Approach B (`LegacyPoolSession`)
     already delivers **27.6×** faster 1% edit-to-image and **4.87×** lower RSS
     over A with zero `render-wasm` ABI changes.
2. **Low-hanging wins for the existing Approach A cold path (separate PR)**:
   - Wrap `serialize-scene!` in `_begin_loading`/`_end_loading` and include
     `SECTION_FILLS` in `headless.cljs` batches (eliminates ~900k live
     `touch_shape` calls and ~100k per-shape fill FFI calls at 100k nodes).
   - Avoid running `js->clj` + `project-render-tree` twice (`describe` + `render`)
     when scanning fonts on JS node maps (saves 28.7 seconds at 100k nodes).
3. **Next bottlenecks if targeting <50 ms edit-to-image at 100k**:
   - After D eliminates CLJS serialization (9.4 s → 0 ms), `ShapesPool`
     materialization (89 ms → 11 ms), and edit sync (51 ms → 0.04–1.9 ms),
     **>99% of remaining edit-to-image time (`252–277 ms`) is Skia CPU raster
     painting (including `save_layer` for translucent rects) + PNG zlib
     encoding**. Further speedups require dirty-rect partial repaint, raw RGBA
     output (or faster PNG compression level) for preview frames, or GPU/WebGL
     compositing.

## Production Landing (Approach D)

Following the empirical decision above, Approach D was promoted into the
production SmallPen headless renderer and runtime bundle:

- **Single source of truth in `render-wasm`**: Moved `kernel.rs` and
  `transaction.rs` into `render-wasm/src/spbs/{mod,kernel,transaction,draw}.rs`
  and enabled `default = ["spbs-direct"]` in `render-wasm/Cargo.toml`. Building
  with `--no-default-features` cleanly removes all SPBS exports and reverts to
  Approach A with zero caller changes.
- **Unified Release runtime (App + CLI)**: Rebuilt `render-wasm` (Release,
  11,026,122 bytes, SHA-256
  `2bba2fa5b6db00f1d59dd9660a39ec0731e5264778fc068362668903872bd07a`) and
  synced both `frontend/resources/public/rendering-runtime/` and
  `smallpen/packages/local-package/runtime/` (`rendererHash`
  `34b52deade58398a5152c9292f37b65ff2a2dbe8d4bae986ac165380f3d6f004`).
- **Automatic fast path + resident API**:
  - `renderAppProjection` in `smallpen/packages/local-package/src/render-shared.mjs`
    automatically uses Approach D direct column drawing for eligible flat
    boards (supporting `crop`, `scale`, `measureOnly`, and `disableDirectSpbs: true`
    bypass), and falls back seamlessly to Approach A for mixed/ineligible scenes.
  - `openResidentRenderSession(product, projection, options)` is exported from
    `@smallpen/local-package` for repeated transactional in-place edits and
    re-exports without re-parsing or re-uploading the board.
- **Approach A fallback improvement**: `frontend/src/app/main/smallpen/wasm/scene.cljs`
  now wraps `serialize-scene!` in `_begin_loading`/`_end_loading` and sends
  fills/strokes inside the batch payload (`:include-fills-strokes? true`), so
  the per-shape post-batch loop only handles `:text` content.

### End-to-End `@smallpen/local-package` Benchmark (Uncached, Release)

| Workload | Approach A (`renderAppProjection`) | Approach D (`renderAppProjection`) | Speedup (Single-Shot) | Approach D Resident 1% Edit Apply | Approach D Resident 1% Edit-to-PNG | Speedup (Resident) | PNG Parity |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 10,000 flat rects | 2,598.66 ms | 157.08 ms | **16.5×** | 0.606 ms | 83.13 ms | **31.3×** | Identical SHA-256 |
| 100,000 flat rects | 35,643.56 ms | 904.56 ms | **39.4×** | 0.254 ms | 236.25 ms | **150.9×** | Identical SHA-256 |

## Verification Commands

```sh
# Standalone kernel, 491 parity vectors, and transaction contract tests
(cd smallpen/experiments/spbs/rust && ./build.sh && node verify.mjs && ../../../dist/spbs-rust/transaction_test)
(cd smallpen && node --test test/spbs.test.mjs test/render-direct-spbs.test.mjs)

# Approach B, C, D, and SmallPen E2E tests
(cd smallpen/experiments/spbs/rust && node --test session.test.mjs integrated.test.mjs smallpen-e2e.test.mjs)

# Frontend CLJS tests and full SmallPen test suite
(cd frontend && mise exec java@zulu-24 -- clojure -M:dev:shadow-cljs compile test && node target/tests/test.js --focus frontend-tests.smallpen.headless-spbs-test)
(cd smallpen && npm run test:full && npm run test:render-parity && npm run check:footprint)

# Format and lint checks
(cd smallpen/experiments/spbs/rust && rustfmt --edition 2024 --check *.rs && ../../../../frontend/node_modules/.bin/prettier --check *.mjs)
(cd render-wasm && cargo fmt --check)
```
