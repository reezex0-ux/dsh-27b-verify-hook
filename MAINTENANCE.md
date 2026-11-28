# Maintenance & Ablation Routine

Local coding agent stacks drift continuously as `dsh`, local 27B–32B weights, and inference engines evolve.
Instead of piling on speculative guardrails, run this lightweight 4-step routine **only when**:
1. Upgrading `@deepseek-ai/dsh`,
2. Swapping the local model / quantization / serving config, or
3. Seeing the same failure mode twice in real sessions.

---

## Step 1 — Log Analysis (Evidence First)

Run the built-in log analyzer over recent headless logs or `~/.dsh/sessions`:

```bash
node scripts/analyze-logs.mjs ~/.dsh/sessions /path/to/run-logs
```

Check three numbers:
- **What actually failed?** (`edit` error rate, `Repeat`, `MaxTok`, `Max Bash Streak`)
- **What actually fired?** Which plugin notices (`autoCheck`, `editHeal`, `loopHint`, `recovery`) fired vs stayed at `0` across many runs?
- **Cache health:** Is KV `Cache %` staying high (typically >75% on multi-step turns)?

## Step 2 — Targeted Research (1–2 Specific Questions)

Only look up the specific failure mode that showed up in Step 1 (e.g. a new model's repetition behavior, `llama.cpp` DRY sampling changes, or a new `dsh` Cordis hook API). Avoid adding features that solve hypothetical problems.

## Step 3 — A/B Benchmark: Test Additions AND Subtractions (Ablation)

Run the fast 4-task suite (~3–5 min per variant) against both **candidate additions** and **candidate removals**:

```bash
# Baseline
node bench/run-ab.mjs --patch presets/minimal-27b-headless.yml --label baseline

# Candidate (addition OR ablation)
node bench/run-ab.mjs --patch /tmp/candidate.yml --label candidate
```

**Adoption rule:**
- **Keep an addition** only if it strictly improves pass rate, reduces retries/errors, or cuts time without hurting score.
- **Delete an existing feature** if ablating it gives equal or better score/speed — smaller harnesses survive `dsh` upgrades longer.

## Step 4 — Prune, Unit-Test, and Release

```bash
npm test
dsh --profile headless --patch presets/minimal-27b-headless.yml --dump-config >/dev/null
```

Deploy the exact same `index.js` across machines and commit with the measured A/B table in the commit message.
