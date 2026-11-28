# dsh-27b-verify-hook

**English** | [한국어](README.ko.md)

A lightweight, zero-dependency Cordis plugin and preset pack for [DeepSeek Harness (`dsh`)](https://www.npmjs.com/package/@deepseek-ai/dsh) tuned empirically for local **27B–32B** coding models over OpenAI-compatible endpoints.

## What it does (and why)

Local 27B–32B models have specific failure modes during long autonomous agent runs that differ from frontier models. This plugin adds strictly **zero-noise safety nets**—it stays silent on happy paths and only injects short notices when a concrete failure pattern occurs:

1. **Zero-noise post-edit syntax check (`tools/post-execute`)**
   - Automatically checks `.json`, `.py` (`py_compile` + optional `ruff`), `.js`/`.mjs`/`.cjs` (`node --check`), `.sh`/`.bash` (`bash -n`), `.yml`/`.yaml`, and **`.html`/`.htm` inline `<script>` blocks** right after edits.
   - Also extracts target files written via shell redirection (`cat > path`, `tee path`), since 27B models frequently write files via `bash` instead of `write`.
2. **`edit` failure self-healing excerpt (`tools/post-execute`)**
   - Silent on passing edits. When `edit` fails due to a whitespace/anchor mismatch, injects a compact numbered excerpt around the closest matching line (`[edit-heal]`) so the model fixes it in one turn instead of re-reading or looping.
3. **Unmodified similar-bash loop hint (`tools/post-execute`)**
   - `dsh`'s built-in `repeat-tool-reminder` only catches identical tool arguments. When a local model tweaks a single flag (e.g., `--virtual-time-budget=20000` → `30000`) and runs the same execution/check command 5+ times in a row without editing any file, this emits one concise `[loop-hint]` to break the spin. Read-only exploration commands (`grep`, `rg`, `ls`, `cat`, `sed`, `head`, `tail`, `find`) are excluded.
4. **Stop-boundary safety-net recoveries (`agent/turn-stopping`)**
   - **Gate 1 (`max-tokens` recovery, max 3/turn):** differentiates a *thinking blowout* (`thinking` hit `max_tokens` before any tool call) from a *truncated large write*, steering the model toward small modular files (`<250` lines each).
   - **Gate 2 (`thinking-only` / empty-response recovery, max 2/turn):** recovers when a step terminates after thinking without emitting text or a tool call.
   - **Gate 3 (gateway-agnostic repetition recovery with consecutive escalation):** catches both local gateway cutoffs (`the model kept repeating itself`) and raw repeated lines / inline token loops directly in the assistant stream. Steers a clean rewrite on the 1st hit, escalates to a strategy switch on the 2nd consecutive hit, and allows a clean stop on the 3rd consecutive hit to avoid burning tokens in a poisoned-history attractor.

## Ablation & A/B benchmark results

Tested on `Inkling-2-Mini Q4_K_XL` (128K context) across the bundled 4-task suite (`bench/run-ab.mjs`, 17 hidden assertions):

| Variant | Score | Total Time | Steps | Notes |
|---|---:|---:|---:|---|
| `A_no_hook` (bare `minimal-27b`) | 17/17 | 77.6s | 22 | No plugin safety nets |
| `B_v2_base` (`v2.0` + `[auto-verify hint]`) | 17/17 | 72.1s | 23 | Project verify hint added 1 step & 5.7s overhead |
| **`C_v21_lean` (`v2.1` pruned + `edit-heal`)** | **17/17** | **66.4s** | **22** | **Fastest (-14% vs bare, -8% vs v2.0); pruned ~80 lines of dead/hint code** |

## What is intentionally excluded (verified regressions & ablations)

Based on 7-way coding benchmarks (`T5`–`T7`, 25 hidden tests), long-horizon Free-mode runs, and ablation testing on `Inkling-2-Mini Q4_K_XL`:

- **No `[auto-verify hint]` (`detectProjectVerifyCommands`):** ablated in `v2.1.0`—27B already ran `unittest`/`pytest`/`node` autonomously, and removing ~70 lines of hint injection improved speed (`72.1s → 66.4s`) at identical `17/17` accuracy.
- **No `verify-on-stop` gate:** forcing an extra stop-boundary verification turn dropped 27B coding benchmark accuracy from **22/25 (88%) → 13/25 (52%)** due to duplicate runs and thinking timeouts.
- **No `reasoningEffort: high` default:** forcing `high` effort on open-ended tasks caused 65K-token thinking blowouts with zero bytes written to disk.
- **No `hashline` MCP override:** native `tool-fs` (`read`, `readImage`, `write`, `edit`) + `tool-fs-search` outperformed `hashline` on both speed and pass rate for 27B.

## Maintenance routine & tools

See [`MAINTENANCE.md`](MAINTENANCE.md) for the repeatable 4-step routine (*Log Analysis → Targeted Research → A/B & Ablation → Prune & Release*):

- `node scripts/analyze-logs.mjs <log-or-session-dir>` — inspect step counts, tool errors, KV cache hit %, repetition/max-token hits, and bash streaks
- `node bench/run-ab.mjs --patch <patch.yml> --label <name>` — run the 4-task A/B + ablation benchmark (~1–2 min per variant)

## Install into `dsh`

```bash
git clone https://github.com/reezex0-ux/dsh-27b-verify-hook.git ~/.dsh/plugins/dsh-27b-verify-hook
```

Link into your `dsh` profile (`web` and/or `headless`):

```bash
mkdir -p ~/.dsh/profiles/headless/node_modules/@local
ln -sfn ../../../../plugins/dsh-27b-verify-hook ~/.dsh/profiles/headless/node_modules/@local/dsh-27b-verify-hook
```

Add the plugin entry to your profile patch (see [`presets/minimal-27b-headless.yml`](presets/minimal-27b-headless.yml) and [`presets/minimal-27b-web.yml`](presets/minimal-27b-web.yml)):

```yaml
- insert:
    - id: verify-hook-27b
      name: '@local/dsh-27b-verify-hook'
```

## Configuration options

All options are optional:

```yaml
- id: verify-hook-27b
  name: '@local/dsh-27b-verify-hook'
  config:
    maxTruncationRecoveries: 3
    maxEmptyRecoveries: 2
    maxRepeatRecoveries: 3
    maxConsecutiveRepeats: 2
    unmodifiedBashLoopThreshold: 5
    checkBashWrites: true
    checkHtmlScripts: true
    repetitionPatterns:
      - 'the model kept repeating itself'
      - 'stopped:\s*repetition'
```

## Development & tests

Requires Node.js 20+ (tested on Node 24) with zero npm dependencies:

```bash
npm test
```

## License

MIT — see [`LICENSE`](LICENSE).
