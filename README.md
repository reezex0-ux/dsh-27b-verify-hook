# dsh-27b-verify-hook (v3.0 ??Meta-Harness Edition)

[?쒓뎅??README](./README.ko.md)

**Meta-Harness (`arXiv:2603.28052`) outer-loop harness optimizer, zero-noise Cordis plugin, modular Train/Held-out benchmark suite, and raw trace analyzer** for [DeepSeek Harness (`dsh`)](https://github.com/deepseek-ai/deepseek-harness) tuned for local 27B??5B models (e.g., Muse-Glimmer-1.5-30B 256K, Qwen 27B??5B).

---

## What's Inside (v3.0.0)

### 1. Zero-Noise Cordis Runtime Plugin (`index.js`)
Fires **only** on real failure/stall/truncation signals so clean turns preserve KV cache and avoid distracting local models:
- **Turn-1 `[env-bootstrap]`**: Compact depth-2 workspace map + available tool probe (injected once on turn 1 step 1).
- **Syntax `[auto-check]`**: Fast check after file edits/writes (`py_compile`, `ruff`, `node --check`, `bash -n`, JSON, YAML, inline HTML `<script>`).
- **Smart `[edit-heal]`**: On failed `edit`, detects whether `new_string` is already present in the file (discovered automatically by Meta-Harness!) or locates the closest `old_string` anchor with a compact numbered excerpt.
- **Loop & Stall Recovery**: `[loop-hint]` (unmodified repeated bash commands), `[missing-artifact]` / `[missing-dep]`, `[failure-adapt]`, `[post-error-stall]`, `[hang-timeout]`, and 3 stop-recovery gates (`repetition`, `max_tokens`, `thinking-only`).
- **Opt-in Hook Telemetry**: Set `DSH_HOOK_TRACE=1` during benchmarking to record every hook firing as structured JSONL on `stderr` (completely silent in production).

### 2. Meta-Harness Outer-Loop Optimizer (`meta-harness/`)
Implements the core design principles of **Meta-Harness: End-to-End Optimization of Model Harnesses** ([arXiv:2603.28052](https://arxiv.org/abs/2603.28052)):
- **Uncompressed Filesystem Experience Store (`meta-harness/store/runs/<run-id>/`)**: Stores each candidate's full `harness/{index.js, preset.yml, patch.diff}`, `hypothesis.md`, `scores.json`, and full raw execution traces (`traces/*.ndjson`, `.stderr`, `.verify.json`).
- **Experience Query CLI (`meta-harness/mh.mjs`)**: `init`, `eval`, `frontier` (multi-objective Pareto across `passRate ??, `elapsedS ??, `totalTokens ??, `steps ??), `list`, `diff <runA> <runB>`, `failures <runId>`, `trace <runId> <taskId>`, `audit <dir>`, `evolve`, and `promote`.
- **Physically Isolated Proposer Sandbox + `PROPOSER_SKILL.md`**: Runs coding-agent proposers (`codex`, `claude`, or `dsh`) in a sandbox containing ONLY `harness/`, `test/`, `tools/mh.mjs`, and `store/` (`train` runs only) ??`bench/` and `heldout/` are physically absent.
- **Anti-Overfitting Leakage Auditor (`meta-harness/lib/audit.mjs`)**: Blocks syntax errors, missing Cordis exports, secrets, and any hardcoded benchmark task/symbol identifiers.

### 3. Modular Hard Benchmark Suite (`bench/`)
- **Train Split (`bench/tasks-train.mjs`, 6 tasks / 30 assertions)**: `H1` multi-file Python refactor, `H2` asyncio concurrency race, `H3` mini SQL query engine, `H4` corrupted NDJSON log pipeline, `H7` Node.js ESM event router bugs, `H8` transactional SQLite ledger migration.
- **Held-out Split (`bench/tasks-heldout.mjs`, 4 tasks / 20 assertions)**: `H5` framed protocol state machine, `H6` DAG scheduler, `H9` Node.js ESM AsyncLRUCache + single-flight stampede protection, `H10` Decimal financial CSV reconciler CLI.
- **Fast A/B Smoke Suite (`bench/run-ab.mjs`)**: `S1..S6` quick verification.

---

## Live Pilot Benchmark (M8 Muse-Glimmer-1.5-30B 쨌 Citri Vulkan 쨌 256K)

Running `mh evolve --iterations 2 --proposer codex` over `v2.4.0` raw traces automatically diagnosed a 4-step wasted recovery loop in `H3` (`buildEditFailureHint` returning `null` when `new_string` was already written and `old_string` was absent) and produced `run-001-iter1-codex` (passing `20/20` unit tests + `audit PASS`):

| Split | Candidate | Pass | Time | Steps | Calls | Tokens |
|---|---|---:|---:|---:|---:|---:|
| **Train** (`H1..H4,H7..H8`) | `run-000-v24-baseline` | 30/30 (100%) | 292.2s | 48 | 71 | 335,544 |
| **Train** (`H1..H4,H7..H8`) | `run-001-iter1-codex` | **30/30 (100%)** | **249.9s (-14.5%)** | **39 (-18.8%)** | **57 (-19.7%)** | **254,282 (-24.2%)** |
| **Held-out** (`H5..H6,H9..H10`) | `run-000-v24-baseline` | 20/20 (100%) | 176.5s | 29 | 33 | ??|
| **Held-out** (`H5..H6,H9..H10`) | `run-001-iter1-codex` | **20/20 (100%)** | 188.3s | 31 | 35 | ??|
| **Combined (10 tasks)** | `v2.4.0` -> `v3.0.0` | **50/50 -> 50/50** | **468.7s -> 438.2s (-6.5%)** | **77 -> 70 (-9.1%)** | **104 -> 92 (-11.5%)** | ??|

---

## Quick Start

```bash
# Run unit tests (21 tests: Cordis plugin + Meta-Harness core)
npm test

# Static anti-overfitting & contract audit
npm run mh:audit

# Initialize experience store & evaluate baseline
node meta-harness/mh.mjs init
node meta-harness/mh.mjs eval --split train --label baseline

# Evolve harness automatically with raw filesystem trace feedback
node meta-harness/mh.mjs evolve --iterations 2 --proposer codex

# Verify generalization on blind held-out split and apply if clean
node meta-harness/mh.mjs promote <best-run-id> --baseline <baseline-run-id> --apply
```

See [MAINTENANCE.md](./MAINTENANCE.md) for the full operational routine and presets under `presets/`.
