# dsh-27b-verify-hook

**English** | [한국어](README.ko.md)

A lightweight, zero-dependency Cordis plugin and preset pack for [DeepSeek Harness (`dsh`)](https://www.npmjs.com/package/@deepseek-ai/dsh) tuned empirically for local **27B–32B** coding models over OpenAI-compatible endpoints.

## What it does (and why)

Local 27B–32B models have specific failure modes during long autonomous agent runs that differ from frontier models. This plugin adds strictly **zero-noise safety nets**—it stays silent on happy paths and only injects short notices when a concrete failure pattern occurs:

1. **Zero-noise post-edit syntax check (`tools/post-execute`)**
   - Automatically checks `.json`, `.py` (`py_compile` + optional `ruff`), `.js`/`.mjs`/`.cjs` (`node --check`), `.sh`/`.bash` (`bash -n`), `.yml`/`.yaml`, and **`.html`/`.htm` inline `<script>` blocks** right after edits.
   - Also extracts target files written via shell redirection (`cat > path`, `tee path`), since 27B models frequently write files via `bash` instead of `write`.
   - Emits a one-time `[auto-verify hint]` per project root (`package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`).
2. **Unmodified similar-bash loop hint (`tools/post-execute`)**
   - `dsh`'s built-in `repeat-tool-reminder` only catches identical tool arguments. When a local model tweaks a single flag (e.g., `--virtual-time-budget=20000` → `30000`) and runs the same shell check 5+ times in a row without editing any file, this emits one concise `[loop-hint]` to break the spin.
3. **Stop-boundary safety-net recoveries (`agent/turn-stopping`)**
   - **Gate 1 (`max-tokens` recovery, max 3/turn):** differentiates a *thinking blowout* (`thinking` hit `max_tokens` before any tool call) from a *truncated large write*, steering the model toward small modular files (`<250` lines each).
   - **Gate 2 (`thinking-only` / empty-response recovery, max 2/turn):** recovers when a step terminates after thinking without emitting text or a tool call.
   - **Gate 3 (`repetition-guard` recovery with consecutive escalation):** catches local gateway repetition cutoffs (e.g., `the model kept repeating itself`). Steers a clean rewrite on the 1st hit, escalates to a strategy switch on the 2nd consecutive hit, and allows a clean stop on the 3rd consecutive hit so the model does not waste tokens inside a poisoned-history repetition attractor.

## What is intentionally excluded (verified regressions)

Based on 7-way coding benchmarks (`T5`–`T7`, 25 hidden tests) and long-horizon Free-mode runs on a local 27B model (`Inkling-2-Mini Q4_K_XL`, 128K context):

- **No `verify-on-stop` gate:** forcing an extra stop-boundary verification turn dropped 27B coding benchmark accuracy from **22/25 (88%) → 13/25 (52%)** due to duplicate runs and thinking timeouts.
- **No `reasoningEffort: high` default:** forcing `high` effort on open-ended tasks caused 65K-token thinking blowouts with zero bytes written to disk.
- **No `hashline` MCP override:** native `tool-fs` (`read`, `readImage`, `write`, `edit`) + `tool-fs-search` outperformed `hashline` on both speed and pass rate for 27B.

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
