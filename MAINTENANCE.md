# Meta-Harness Maintenance & Evolution Routine (`arXiv:2603.28052`)

Local coding-agent stacks drift continuously as `dsh`, local 27B??5B weights, and inference engines evolve.
Instead of manual guesswork or lossy score summaries, `dsh-27b-verify-hook` v3.0 implements the **Meta-Harness** outer-loop code-space optimization workflow:

1. **Filesystem Experience Store (`meta-harness/store/runs/<run-id>/`)**: Every candidate stores full source (`index.js`, `preset.yml`, `patch.diff`), `hypothesis.md`, structured `scores.json`, and **raw uncompressed execution traces** (`traces/*.ndjson`, `.stderr`, `.verify.json`).
2. **Physical Train / Held-out Isolation**:
   - **Train (6 tasks / 30 assertions)**: `bench/tasks-train.mjs` (`H1..H4, H7..H8`) ??exposed to the proposer ONLY through raw traces in `meta-harness/store/`.
   - **Held-out (4 tasks / 20 assertions)**: `bench/tasks-heldout.mjs` (`H5..H6, H9..H10`) ??physically excluded from the proposer sandbox and stored separately under `meta-harness/heldout/`.
3. **Anti-Overfitting & Unit-Test Gates**: Every candidate must pass `node --test test/*.test.mjs`, `node meta-harness/mh.mjs audit <dir>`, and `dsh --dump-config` before benchmark evaluation.

---

## Standard Evolution Workflow

```bash
# 1. Initialize store & verify live local LLM endpoint
node meta-harness/mh.mjs init

# 2. Evaluate baseline on train split (captures full raw traces + hook telemetry)
node meta-harness/mh.mjs eval --split train --label baseline

# 3. Run automated Meta-Harness outer loop (codex | claude | dsh proposer)
node meta-harness/mh.mjs evolve --iterations 3 --proposer codex

# 4. Inspect Pareto frontier, failures, traces, and code+score diffs
node meta-harness/mh.mjs frontier
node meta-harness/mh.mjs diff run-000-baseline run-001-iter1-codex
node meta-harness/mh.mjs failures run-001-iter1-codex
node meta-harness/mh.mjs trace run-001-iter1-codex H3 --errors-only

# 5. Blind Held-out Promotion Gate (rejects any candidate that regresses held-out)
node meta-harness/mh.mjs promote run-001-iter1-codex --baseline run-000-baseline

# 6. Deploy verified winner to repo & ~/.dsh/plugins/dsh-27b-verify-hook (auto-backup)
node meta-harness/mh.mjs promote run-001-iter1-codex --baseline run-000-baseline --apply
```

## Adoption & Ablation Rules
- **Keep an addition** only if it moves the **Pareto frontier** (`passRate ??, `elapsedS ??, `totalTokens ??, `steps ??) on `train` **without regressing `heldout`**.
- **Delete/ablate an existing hook** if `DSH_HOOK_TRACE=1` shows it stays at `0` across real runs or adds tokens/latency without improving scores.
- **Zero-noise invariant**: Clean turns must emit zero extra harness text.
