import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { auditCandidate } from './audit.mjs'

/**
 * Creates a strictly isolated proposer sandbox containing ONLY:
 *   - harness/{index.js, preset.yml} (editable copy from parent run)
 *   - test/verify-hook.test.mjs (rewritten to import ../harness/index.js)
 *   - tools/ (mh.mjs + lib/{store,trace,audit}.mjs + analyze-logs.mjs)
 *   - store -> symlink to meta-harness/store (train runs ONLY!)
 *   - PROPOSER_SKILL.md
 *
 * Notice: bench/ (especially tasks-heldout.mjs) and meta-harness/heldout/ are
 * COMPLETELY ABSENT from the sandbox to physically prevent benchmark leakage.
 */
export function buildProposerSandbox({ repoRoot, parentHarnessDir, storeRoot, iteration }) {
  const sandbox = mkdtempSync(join(tmpdir(), `mh-proposer-iter${iteration}-`))
  mkdirSync(join(sandbox, 'harness'), { recursive: true })
  mkdirSync(join(sandbox, 'test'), { recursive: true })
  mkdirSync(join(sandbox, 'tools', 'lib'), { recursive: true })
  mkdirSync(join(sandbox, 'scripts'), { recursive: true })

  cpSync(join(parentHarnessDir, 'index.js'), join(sandbox, 'harness', 'index.js'))
  cpSync(join(parentHarnessDir, 'preset.yml'), join(sandbox, 'harness', 'preset.yml'))

  const origTest = readFileSync(join(repoRoot, 'test', 'verify-hook.test.mjs'), 'utf8')
  const rewrittenTest = origTest.replace(/from '\.\.\/index\.js'/g, "from '../harness/index.js'")
  writeFileSync(join(sandbox, 'test', 'verify-hook.test.mjs'), rewrittenTest, 'utf8')

  cpSync(join(repoRoot, 'meta-harness', 'mh.mjs'), join(sandbox, 'tools', 'mh.mjs'))
  for (const mod of ['store.mjs', 'trace.mjs', 'regression.mjs', 'audit.mjs', 'patch.mjs', 'proposer.mjs']) {
    const src = join(repoRoot, 'meta-harness', 'lib', mod)
    if (existsSync(src)) cpSync(src, join(sandbox, 'tools', 'lib', mod))
  }
  cpSync(join(repoRoot, 'scripts', 'analyze-logs.mjs'), join(sandbox, 'scripts', 'analyze-logs.mjs'))
  cpSync(join(repoRoot, 'meta-harness', 'PROPOSER_SKILL.md'), join(sandbox, 'PROPOSER_SKILL.md'))
  cpSync(resolve(storeRoot), join(sandbox, 'store'), { recursive: true })

  writeFileSync(
    join(sandbox, 'package.json'),
    JSON.stringify({ name: 'mh-proposer-sandbox', type: 'module', private: true }, null, 2) + '\n',
    'utf8',
  )
  return sandbox
}

export function runUnitTestsAgainstHarness(repoRoot, candidateIndexPath, extraTestPath = null) {
  const tmpDir = mkdtempSync(join(tmpdir(), 'mh-unit-test-'))
  try {
    const testSrc = readFileSync(extraTestPath || join(repoRoot, 'test', 'verify-hook.test.mjs'), 'utf8')
    const absCand = resolve(candidateIndexPath)
    const patched = testSrc
      .replace(/from '\.\.\/index\.js'/g, `from '${absCand}'`)
      .replace(/from '\.\.\/harness\/index\.js'/g, `from '${absCand}'`)
    const testFile = join(tmpDir, 'verify-hook.test.mjs')
    writeFileSync(testFile, patched, 'utf8')
    const run = spawnSync(process.execPath, ['--test', testFile], {
      cwd: tmpDir,
      encoding: 'utf8',
      timeout: 30000,
    })
    return {
      ok: run.status === 0,
      exitCode: run.status,
      output: `${run.stdout || ''}\n${run.stderr || ''}`.trim().slice(-2000),
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

export function invokeProposer({
  proposer = 'claude',
  sandbox,
  parentRunId,
  iteration,
  frontierSummary,
  extraGuidance = '',
  timeoutS = 300,
  dshPatchPath = null,
}) {
  const prompt = [
    `Read PROPOSER_SKILL.md carefully and execute Meta-Harness iteration ${iteration}.`,
    `You are evolving candidate parent "${parentRunId}".`,
    '',
    'Current Experience Store Frontier Summary:',
    frontierSummary,
    '',
    extraGuidance ? `Additional Constraint / Feedback:\n${extraGuidance}\n` : '',
    'Steps:',
    '1. Run `node tools/mh.mjs frontier --store ./store` and `node tools/mh.mjs failures ' + parentRunId + ' --store ./store`.',
    '2. Inspect raw traces (`node tools/mh.mjs trace ...` or `grep`/`cat` on `store/runs/*/traces/*.ndjson`) to diagnose the highest-impact general failure or inefficiency.',
    '3. Make ONE clean, cohesive, domain-general improvement (or targeted ablation) to `harness/index.js` and/or `harness/preset.yml`. Add/update unit tests in `test/verify-hook.test.mjs` if you add a new behavior.',
    '4. Write your causal diagnosis and change rationale to `hypothesis.md`.',
    '5. Run BOTH `node --test test/verify-hook.test.mjs` AND `node tools/mh.mjs audit ./harness` and ensure both pass with exit code 0.',
    '6. Do NOT inspect or access any files outside this workspace directory.',
  ].join('\n')

  let cmd
  let args
  let input = undefined

  if (proposer === 'claude') {
    cmd = 'claude'
    args = ['-p', '--dangerously-skip-permissions', prompt]
  } else if (proposer === 'codex') {
    cmd = 'codex'
    args = ['exec', '--dangerously-bypass-approvals-and-sandbox', '--skip-git-repo-check', '-C', sandbox, '-']
    input = prompt
  } else if (proposer === 'dsh') {
    if (!dshPatchPath) throw new Error('dsh proposer requires dshPatchPath')
    cmd = 'dsh'
    args = ['--profile', 'headless', '--patch', dshPatchPath, '--permission-mode', 'danger-full-access', prompt]
  } else {
    throw new Error(`Unsupported proposer backend: ${proposer} (expected claude|codex|dsh)`)
  }

  const t0 = Date.now()
  const res = spawnSync(cmd, args, {
    cwd: sandbox,
    encoding: 'utf8',
    input,
    timeout: timeoutS * 1000,
    maxBuffer: 25 * 1024 * 1024,
  })
  const elapsedS = Number(((Date.now() - t0) / 1000).toFixed(1))

  const harnessDir = join(sandbox, 'harness')
  const audit = auditCandidate(harnessDir, { requirePreset: true })
  const unitTests = runUnitTestsAgainstHarness(sandbox, join(harnessDir, 'index.js'), join(sandbox, 'test', 'verify-hook.test.mjs'))
  const hypothesis = existsSync(join(sandbox, 'hypothesis.md'))
    ? readFileSync(join(sandbox, 'hypothesis.md'), 'utf8')
    : ''

  return {
    proposer,
    exitCode: res.status,
    timedOut: res.error?.code === 'ETIMEDOUT',
    elapsedS,
    stdoutTail: String(res.stdout || '').slice(-3000),
    stderrTail: String(res.stderr || '').slice(-1500),
    harnessDir,
    testPath: join(sandbox, 'test', 'verify-hook.test.mjs'),
    hypothesis,
    audit,
    unitTests,
  }
}
