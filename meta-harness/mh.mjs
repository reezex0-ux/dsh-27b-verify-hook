#!/usr/bin/env node
/**
 * Meta-Harness CLI (arXiv:2603.28052) for DeepSeek Harness (dsh-27b-verify-hook)
 *
 * Commands:
 *   init                                  Initialize store & check environment
 *   audit <candidateDir>                  Run syntax, contract, secret & anti-overfitting leakage audit
 *   eval --candidate <dir> [opts]         Validate & evaluate a candidate harness into the experience store
 *   frontier [--top N] [--json]           Show Pareto frontier over evaluated train runs
 *   list | top [k]                        Show ranked evaluated runs
 *   diff <runA> <runB>                    Show code diff + per-task score/time/step deltas
 *   failures <runId> [--task ID]          Extract failed tasks, assertions, error timelines & trace paths
 *   trace <runId> <taskId> [opts]         Inspect raw NDJSON execution trace step-by-step
 *   evolve [opts]                         Run automated Meta-Harness outer optimization loop
 *   promote <runId> [--apply] [opts]      Run blind held-out generalization gate & optionally deploy live
 */
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { auditCandidate } from './lib/audit.mjs'
import { DEFAULT_RUNTIME, probeModelInfo, renderCandidatePatch } from './lib/patch.mjs'
import { buildProposerSandbox, invokeProposer, runUnitTestsAgainstHarness } from './lib/proposer.mjs'
import {
  computeParetoFrontier,
  diffRuns,
  ensureStoreDirs,
  getStorePaths,
  listRuns,
  loadRun,
  nextRunId,
  refreshFrontierFile,
  selectBestRun,
  sha256File,
  sortRunRows,
  summarizeRunRow,
  writeRunArtifact,
} from './lib/store.mjs'
import {
  TB2_REGRESSION_TASKS,
  aggregateTrials,
  evaluateRegressionGate,
  formatRegressionReport,
} from './lib/regression.mjs'
import { formatTraceSummary, parseTraceNdjson, summarizeRunFailures } from './lib/trace.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = existsSync(join(__dirname, '..', 'bench', 'run-hard.mjs'))
  ? resolve(__dirname, '..')
  : resolve(__dirname, '..')

function parseCliArgs(argv) {
  const positional = []
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const key = a.slice(2)
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next
        i++
      } else {
        flags[key] = true
      }
    } else {
      positional.push(a)
    }
  }
  return { positional, flags }
}

function resolveStoreRoot(flags) {
  if (flags.store) return resolve(flags.store)
  return getStorePaths(REPO_ROOT).storeRoot
}

function formatRunsTable(rows, frontierIds = new Set()) {
  if (rows.length === 0) return '(no runs recorded yet)'
  const header = 'PF | Run ID                     | Parent               | Pass    | Rate   | Time(s) | Steps | Errs | Tokens   | Proposer'
  const sep = '-'.repeat(header.length)
  const lines = [header, sep]
  for (const r of rows) {
    const pf = frontierIds.has(r.runId) ? ' *' : '  '
    const passStr = `${r.passed}/${r.total}`.padEnd(7)
    const rateStr = `${(r.passRate * 100).toFixed(1)}%`.padStart(6)
    lines.push(
      `${pf} | ${r.runId.padEnd(26)} | ${String(r.parentId || '-').padEnd(20)} | ${passStr} | ${rateStr} | ${String(r.elapsedS).padStart(7)} | ${String(r.steps).padStart(5)} | ${String(r.totalToolErrors ?? 0).padStart(4)} | ${String(r.totalTokens ?? 0).padStart(8)} | ${r.proposer}`,
    )
  }
  return lines.join('\n')
}

function ensureBaselineSeedDir(repoRoot) {
  const dir = mkdtempSync(join(tmpdir(), 'mh-seed-cand-'))
  cpSync(join(repoRoot, 'index.js'), join(dir, 'index.js'))
  const preferredPreset = existsSync(join(repoRoot, 'presets', 'minimal-local-30b-headless.yml'))
    ? join(repoRoot, 'presets', 'minimal-local-30b-headless.yml')
    : join(repoRoot, 'presets', 'minimal-27b-headless.yml')
  cpSync(preferredPreset, join(dir, 'preset.yml'))
  return dir
}

async function evaluateCandidate({
  candidateDir,
  split = 'train',
  label = 'cand',
  parentId = null,
  proposer = 'manual',
  tasks = null,
  timeout = null,
  maxTimeout = null,
  dshBin = 'dsh',
  hypothesis = '',
  runtime = DEFAULT_RUNTIME,
  testPath = null,
  skipUnitTests = false,
}) {
  const paths = ensureStoreDirs(REPO_ROOT)
  const isTb2Split = split === 'tb2-train' || split === 'tb2-heldout' || split === 'tb2-regress' || split === 'tb2-all'
  const isHeldoutSplit = split === 'heldout' || split === 'heldout2' || split === 'tb2-heldout'
  const targetRunsDir = isHeldoutSplit ? paths.heldoutRunsDir : paths.runsDir

  // 1. Static anti-overfitting & syntax audit gate
  const audit = auditCandidate(candidateDir, { requirePreset: true })
  if (!audit.ok) {
    console.error(`[AUDIT FAILED] ${candidateDir}:`)
    for (const iss of audit.issues) console.error(`  - [${iss.code}] ${iss.message}`)
    return { ok: false, stage: 'audit', audit }
  }

  // 2. Unit test gate
  let unitTests = { ok: true, skipped: skipUnitTests }
  if (!skipUnitTests) {
    unitTests = runUnitTestsAgainstHarness(REPO_ROOT, join(candidateDir, 'index.js'), testPath)
    if (!unitTests.ok) {
      console.error(`[UNIT TESTS FAILED]\n${unitTests.output}`)
      return { ok: false, stage: 'unit-tests', unitTests }
    }
  }

  // 3. Render isolated headless patch YAML pointing at candidate index.js & validate via dsh --dump-config
  const evalTmp = mkdtempSync(join(tmpdir(), `mh-eval-${label.replace(/[^a-zA-Z0-9._-]/g, '_')}-`))
  const patchPath = join(evalTmp, 'candidate-patch.yml')
  const logsDir = join(evalTmp, 'traces')
  const jsonOut = join(evalTmp, 'scores.json')
  mkdirSync(logsDir, { recursive: true })

  try {
    renderCandidatePatch({ candidateDir, outPath: patchPath, runtime })
    const dumpCheck = spawnSync(dshBin, ['--profile', 'headless', '--patch', patchPath, '--dump-config'], {
      encoding: 'utf8',
      timeout: 20000,
    })
    if (dumpCheck.status !== 0) {
      console.error(`[CONFIG VALIDATION FAILED]\n${dumpCheck.stderr || dumpCheck.stdout}`)
      return { ok: false, stage: 'dump-config', error: dumpCheck.stderr || dumpCheck.stdout }
    }

    // 4. Probe M8 model metadata
    const modelInfo = await probeModelInfo(runtime.baseURL)

    // 5. Execute benchmark suite (native hard/hard2 OR official Terminal-Bench 2.0 Docker)
    const effectiveHardTimeout = timeout != null && timeout > 0 ? timeout : 240
    const benchArgs = isTb2Split
      ? [
          join(REPO_ROOT, 'bench', 'run-tb2.mjs'),
          '--candidate',
          candidateDir,
          '--label',
          label,
          ...(timeout != null && timeout > 0 ? ['--timeout', String(timeout)] : []),
          ...(maxTimeout != null && maxTimeout > 0 ? ['--max-timeout', String(maxTimeout)] : []),
          '--base-url',
          runtime.baseURL,
          '--save-logs',
          logsDir,
          '--json-out',
          jsonOut,
          ...(tasks ? ['--tasks', Array.isArray(tasks) ? tasks.join(',') : String(tasks)] : ['--split', split]),
        ]
      : [
          join(REPO_ROOT, 'bench', 'run-hard.mjs'),
          '--patch',
          patchPath,
          '--label',
          label,
          '--timeout',
          String(effectiveHardTimeout),
          '--dsh',
          dshBin,
          '--save-logs',
          logsDir,
          '--json-out',
          jsonOut,
          ...(tasks ? ['--tasks', Array.isArray(tasks) ? tasks.join(',') : String(tasks)] : ['--split', split]),
        ]

    const env = { ...process.env }
    if (!env[runtime.apiKeyEnv]) env[runtime.apiKeyEnv] = 'dummy-local'

    const benchRun = spawnSync(process.execPath, benchArgs, {
      cwd: REPO_ROOT,
      env,
      stdio: 'inherit',
    })
    if (benchRun.status !== 0 || !existsSync(jsonOut)) {
      return { ok: false, stage: 'benchmark', exitCode: benchRun.status }
    }

    const scores = JSON.parse(readFileSync(jsonOut, 'utf8'))
    const runId = nextRunId(targetRunsDir, label)
    const parentHarnessDir = parentId ? join(paths.runsDir, parentId, 'harness') : null

    const runDir = writeRunArtifact({
      runsDir: targetRunsDir,
      runId,
      parentId,
      parentHarnessDir,
      candidateDir,
      label,
      split: isHeldoutSplit ? 'heldout' : 'train',
      suiteSplit: split,
      proposer,
      modelInfo,
      audit,
      unitTests,
      hypothesis,
      scores,
      tracesSrcDir: logsDir,
    })

    let frontier = null
    if (!isHeldoutSplit) {
      frontier = refreshFrontierFile(paths.storeRoot)
    }

    console.log(`\n[STORED] ${runId} -> ${runDir}`)
    return { ok: true, runId, runDir, scores, frontier }
  } finally {
    rmSync(evalTmp, { recursive: true, force: true })
  }
}

async function cmdInit() {
  const paths = ensureStoreDirs(REPO_ROOT)
  const model = await probeModelInfo(DEFAULT_RUNTIME.baseURL)
  console.log('Meta-Harness Experience Store initialized:')
  console.log(`  Train store  : ${paths.storeRoot}`)
  console.log(`  Heldout store: ${paths.heldoutRoot}`)
  console.log(`  Live model   : ${JSON.stringify(model)}`)
}

function cmdAudit(positional) {
  const target = resolve(positional[0] || '.')
  const res = auditCandidate(target, { requirePreset: existsSync(join(target, 'preset.yml')) })
  if (res.ok) {
    console.log(`AUDIT PASS: ${target} (index=${res.indexBytes}B, preset=${res.presetBytes}B, warnings=${res.warnings.length})`)
    for (const w of res.warnings) console.log(`  WARN [${w.code}]: ${w.message}`)
    process.exit(0)
  } else {
    console.error(`AUDIT FAIL: ${target} (${res.issues.length} issues)`)
    for (const iss of res.issues) console.error(`  ERR  [${iss.code}]: ${iss.message}`)
    process.exit(1)
  }
}

function cmdFrontier(flags, limit = null) {
  const storeRoot = resolveStoreRoot(flags)
  const runsDir = join(storeRoot, 'runs')
  const runs = listRuns(runsDir)
  const rows = sortRunRows(runs.map(summarizeRunRow))
  const frontier = computeParetoFrontier(rows)
  const fSet = new Set(frontier.map((r) => r.runId))
  if (flags.json) {
    console.log(JSON.stringify({ totalRuns: rows.length, frontier, ranked: limit ? rows.slice(0, limit) : rows }, null, 2))
    return
  }
  const shown = limit ? rows.slice(0, limit) : frontier
  console.log(limit ? `=== Top ${limit} Runs (store=${storeRoot}) ===` : `=== Pareto Frontier (${frontier.length}/${rows.length} non-dominated) ===`)
  console.log(formatRunsTable(shown, fSet))
}

function cmdList(flags, positional) {
  const limit = positional[0] ? Number(positional[0]) : Number(flags.top || 0) || null
  const storeRoot = resolveStoreRoot(flags)
  const runsDir = join(storeRoot, 'runs')
  const runs = listRuns(runsDir)
  const rows = sortRunRows(runs.map(summarizeRunRow))
  const frontier = computeParetoFrontier(rows)
  const fSet = new Set(frontier.map((r) => r.runId))
  console.log(`=== Evaluated Runs (${rows.length}) ===`)
  console.log(formatRunsTable(limit ? rows.slice(0, limit) : rows, fSet))
}

function cmdDiff(positional, flags) {
  if (positional.length < 2) {
    console.error('Usage: mh diff <runA> <runB>')
    process.exit(2)
  }
  const storeRoot = resolveStoreRoot(flags)
  const res = diffRuns(join(storeRoot, 'runs'), positional[0], positional[1])
  console.log(`=== Diff ${res.runA.runId} -> ${res.runB.runId} ===`)
  console.log(
    `Overall: ${res.runA.passed}/${res.runA.total} (${(res.runA.passRate * 100).toFixed(1)}%, ${res.runA.elapsedS}s, ${res.runA.steps}st)` +
      ` -> ${res.runB.passed}/${res.runB.total} (${(res.runB.passRate * 100).toFixed(1)}%, ${res.runB.elapsedS}s, ${res.runB.steps}st)`,
  )
  console.log('\nPer-task delta:')
  for (const t of res.taskDeltas) {
    console.log(
      `  ${t.status.padEnd(9)} ${t.id} (${t.name}): ${t.a} -> ${t.b} [dPass=${t.dPass >= 0 ? '+' : ''}${t.dPass}, dTime=${t.dTime >= 0 ? '+' : ''}${t.dTime}s, dSteps=${t.dSteps >= 0 ? '+' : ''}${t.dSteps}]`,
    )
  }
  if (!flags['no-code']) {
    console.log('\nCode diff:')
    console.log(res.codeDiff || '(no code diff)')
  }
}

function cmdFailures(positional, flags) {
  const runId = positional[0]
  if (!runId) {
    console.error('Usage: mh failures <runId> [--task H3]')
    process.exit(2)
  }
  const storeRoot = resolveStoreRoot(flags)
  const runDir = join(storeRoot, 'runs', runId)
  if (!existsSync(runDir)) {
    console.error(`Run not found: ${runDir}`)
    process.exit(1)
  }
  const failures = summarizeRunFailures(runDir, flags.task || null)
  if (flags.json) {
    console.log(JSON.stringify(failures, null, 2))
    return
  }
  if (failures.length === 0) {
    console.log(`No failed tasks in ${runId}!`)
    return
  }
  console.log(`=== Failures in ${runId} (${failures.length} tasks) ===`)
  for (const f of failures) {
    console.log(
      `\n[${f.id}] ${f.name}: ${f.passed}/${f.total} | ${f.elapsedS}s | steps=${f.steps} calls=${f.calls} editErr=${f.editErrs} rep=${f.repetitionHits} maxTok=${f.maxTokensHits} to=${f.timedOut ? 1 : 0}`,
    )
    console.log(`  Trace file : store/runs/${runId}/${f.tracePath || '(none)'}`)
    console.log(`  Fail detail: ${f.failDetail || '(none)'}`)
    console.log(`  Notices    : ${JSON.stringify(f.notices)}`)
    if (f.finalText) console.log(`  Final msg  : ${f.finalText}`)
    if (f.errorTimeline.length > 0) {
      console.log('  Error/Notice timeline:')
      for (const e of f.errorTimeline) {
        console.log(`    step ${e.step} [${e.isError ? 'ERR' : 'NOTE'}] ${e.tool}: ${e.snippet}`)
      }
    }
  }
}

function cmdTrace(positional, flags) {
  const [runId, taskId] = positional
  if (!runId || !taskId) {
    console.error('Usage: mh trace <runId> <taskId> [--step N] [--errors-only] [--tail N]')
    process.exit(2)
  }
  const storeRoot = resolveStoreRoot(flags)
  const tracesDir = join(storeRoot, 'runs', runId, 'traces')
  if (!existsSync(tracesDir)) {
    console.error(`Traces dir not found: ${tracesDir}`)
    process.exit(1)
  }
  const match = readdirSync(tracesDir).find(
    (f) => f.endsWith('.ndjson') && (f.startsWith(`${taskId}_`) || f.includes(taskId)),
  )
  if (!match) {
    console.error(`Trace for ${taskId} not found in ${tracesDir}`)
    process.exit(1)
  }
  const parsed = parseTraceNdjson(readFileSync(join(tracesDir, match), 'utf8'))
  console.log(`=== Trace ${runId}/${match} (${parsed.stepCount} steps, ${parsed.eventCount} events) ===`)
  console.log(
    formatTraceSummary(parsed, {
      step: flags.step ? Number(flags.step) : null,
      errorsOnly: Boolean(flags['errors-only']),
      tail: flags.tail ? Number(flags.tail) : 0,
    }),
  )
}

async function cmdEval(flags) {
  const candDir = flags.candidate ? resolve(flags.candidate) : null
  let tempSeed = null
  try {
    const targetDir = candDir || (tempSeed = ensureBaselineSeedDir(REPO_ROOT))
    const hypothesis = flags.hypothesis && existsSync(flags.hypothesis) ? readFileSync(flags.hypothesis, 'utf8') : ''
    const res = await evaluateCandidate({
      candidateDir: targetDir,
      split: flags.split || 'train',
      label: flags.label || (candDir ? 'candidate' : 'baseline'),
      parentId: flags.parent || null,
      proposer: flags.proposer || 'manual',
      tasks: flags.tasks || null,
      timeout: flags.timeout != null ? Number(flags.timeout) : null,
      maxTimeout: flags['max-timeout'] != null ? Number(flags['max-timeout']) : null,
      dshBin: flags.dsh || 'dsh',
      hypothesis,
      runtime: {
        ...DEFAULT_RUNTIME,
        baseURL: flags['base-url'] || DEFAULT_RUNTIME.baseURL,
      },
    })
    if (!res.ok) process.exit(1)
  } finally {
    if (tempSeed) rmSync(tempSeed, { recursive: true, force: true })
  }
}

async function cmdEvolve(flags) {
  const iterations = Number(flags.iterations || 2)
  const proposer = flags.proposer || 'codex'
  const tasks = flags.tasks || null
  const timeout = flags.timeout != null ? Number(flags.timeout) : null
  const maxTimeout = flags['max-timeout'] != null ? Number(flags['max-timeout']) : null
  const proposerTimeout = Number(flags['proposer-timeout'] || 300)
  const dshBin = flags.dsh || 'dsh'
  const runtime = {
    ...DEFAULT_RUNTIME,
    baseURL: flags['base-url'] || DEFAULT_RUNTIME.baseURL,
  }

  const paths = ensureStoreDirs(REPO_ROOT)

  // 1. Ensure baseline exists in train store
  let runs = listRuns(paths.runsDir).filter((r) => r.manifest.split === 'train')
  if (runs.length === 0) {
    console.log('=== No baseline run found in train store; evaluating current repo harness as baseline ===')
    const seedDir = ensureBaselineSeedDir(REPO_ROOT)
    try {
      const baseRes = await evaluateCandidate({
        candidateDir: seedDir,
        split: 'train',
        label: 'baseline',
        proposer: 'seed',
        tasks,
        timeout,
        maxTimeout,
        dshBin,
        hypothesis: '# Baseline Seed\n\nInitial evaluation of current repository harness before Meta-Harness outer loop.\n',
        runtime,
      })
      if (!baseRes.ok) {
        console.error('Baseline evaluation failed; aborting evolve.')
        process.exit(1)
      }
    } finally {
      rmSync(seedDir, { recursive: true, force: true })
    }
    runs = listRuns(paths.runsDir).filter((r) => r.manifest.split === 'train')
  }

  // 2. Outer Meta-Harness loop
  for (let iter = 1; iter <= iterations; iter++) {
    runs = listRuns(paths.runsDir).filter((r) => r.manifest.split === 'train')
    const rows = sortRunRows(runs.map(summarizeRunRow))
    const frontier = computeParetoFrontier(rows)
    const fSet = new Set(frontier.map((r) => r.runId))
    const parentRow =
      flags.parent && flags.parent !== 'best'
        ? rows.find((r) => r.runId === flags.parent) || selectBestRun(rows)
        : selectBestRun(rows)
    const parentRun = loadRun(paths.runsDir, parentRow.runId)
    const frontierTable = formatRunsTable(rows.slice(0, 8), fSet)

    console.log(`\n================================================================`)
    console.log(`=== Meta-Harness Iteration ${iter}/${iterations} | proposer=${proposer} | parent=${parentRow.runId} ===`)
    console.log(`================================================================`)

    const sandbox = buildProposerSandbox({
      repoRoot: REPO_ROOT,
      parentHarnessDir: join(parentRun.dir, 'harness'),
      storeRoot: paths.storeRoot,
      iteration: iter,
    })

    let dshProposerPatch = null
    if (proposer === 'dsh') {
      dshProposerPatch = join(sandbox, '.proposer-dsh-patch.yml')
      renderCandidatePatch({ candidateDir: join(parentRun.dir, 'harness'), outPath: dshProposerPatch, runtime })
    }

    try {
      let proposal = invokeProposer({
        proposer,
        sandbox,
        parentRunId: parentRow.runId,
        iteration: iter,
        frontierSummary: frontierTable,
        timeoutS: proposerTimeout,
        dshPatchPath: dshProposerPatch,
      })

      // Retry once with exact diagnostic feedback if unit tests or audit failed
      if (!proposal.audit.ok || !proposal.unitTests.ok) {
        const feedback = [
          !proposal.audit.ok ? `Audit issues:\n${proposal.audit.issues.map((i) => `- ${i.message}`).join('\n')}` : '',
          !proposal.unitTests.ok ? `Unit test failure:\n${proposal.unitTests.output}` : '',
        ]
          .filter(Boolean)
          .join('\n\n')
        console.log(`[Iter ${iter}] Proposer candidate failed gate; retrying once with feedback...`)
        proposal = invokeProposer({
          proposer,
          sandbox,
          parentRunId: parentRow.runId,
          iteration: iter,
          frontierSummary: frontierTable,
          extraGuidance: `Your previous edit failed validation. Fix these issues cleanly without weakening tests:\n${feedback}`,
          timeoutS: proposerTimeout,
          dshPatchPath: dshProposerPatch,
        })
      }

      if (!proposal.audit.ok || !proposal.unitTests.ok) {
        console.error(`[Iter ${iter}] Candidate STILL failed audit/unit-tests after retry; skipping evaluation.`)
        continue
      }

      // Check that proposer actually modified index.js or preset.yml
      const prevIdxHash = sha256File(join(parentRun.dir, 'harness', 'index.js'))
      const prevPreHash = sha256File(join(parentRun.dir, 'harness', 'preset.yml'))
      const newIdxHash = sha256File(join(proposal.harnessDir, 'index.js'))
      const newPreHash = sha256File(join(proposal.harnessDir, 'preset.yml'))
      if (prevIdxHash === newIdxHash && prevPreHash === newPreHash) {
        console.log(`[Iter ${iter}] Proposer made no changes to harness files; skipping benchmark eval.`)
        continue
      }

      console.log(`[Iter ${iter}] Proposer finished in ${proposal.elapsedS}s (audit=PASS, unitTests=PASS). Evaluating on train split...`)
      const evalRes = await evaluateCandidate({
        candidateDir: proposal.harnessDir,
        split: 'train',
        label: `iter${iter}-${proposer}`,
        parentId: parentRow.runId,
        proposer,
        tasks,
        timeout,
        maxTimeout,
        dshBin,
        hypothesis: proposal.hypothesis || `# Iteration ${iter}\n\n(proposer did not write hypothesis.md)\n`,
        runtime,
        testPath: proposal.testPath,
      })
      if (evalRes.ok) {
        console.log(`[Iter ${iter}] Stored ${evalRes.runId}: ${evalRes.scores.passed}/${evalRes.scores.total} (${evalRes.scores.elapsedS}s, ${evalRes.scores.steps} steps)`)
      }
    } finally {
      rmSync(sandbox, { recursive: true, force: true })
    }
  }

  console.log('\n=== Evolution Complete ??Current Pareto Frontier ===')
  cmdFrontier(flags)
  const finalBest = selectBestRun(listRuns(paths.runsDir).filter((r) => r.manifest.split === 'train'))
  if (finalBest) {
    console.log(`\nNext step (blind held-out generalization gate):`)
    console.log(`  node meta-harness/mh.mjs promote ${finalBest.runId}`)
  }
}

function buildPolicyFromFlags(flags, defaults = {}) {
  const p = { ...defaults }
  if (flags['max-latency-pct'] != null) p.maxLatencyRegressionPct = Number(flags['max-latency-pct'])
  if (flags['max-token-pct'] != null) p.maxTokenRegressionPct = Number(flags['max-token-pct'])
  if (flags['max-step-pct'] != null) p.maxStepRegressionPct = Number(flags['max-step-pct'])
  if (flags['max-p2f'] != null) p.maxPassToFail = Number(flags['max-p2f'])
  if (flags['max-cache-drop'] != null) p.maxCacheDropPct = Number(flags['max-cache-drop'])
  if (flags['no-zero-noise']) p.checkZeroNoise = false
  return p
}

async function runMultiTrialEval(evalOpts, trials = 1) {
  const k = Math.max(1, Number(trials || 1))
  const runs = []
  for (let i = 1; i <= k; i++) {
    const trialLabel = k > 1 ? `${evalOpts.label}-t${i}` : evalOpts.label
    if (k > 1) console.log(`\n--- Trial ${i}/${k} [${trialLabel}] ---`)
    const res = await evaluateCandidate({ ...evalOpts, label: trialLabel })
    if (!res.ok) return { ok: false, runs }
    runs.push(res)
  }
  return {
    ok: true,
    runs,
    agg: aggregateTrials(runs.map((r) => r.scores)),
  }
}

async function cmdRegress(flags) {
  const paths = ensureStoreDirs(REPO_ROOT)
  const candDir = flags.candidate ? resolve(flags.candidate) : null
  const split = flags.split || 'tb2-regress'
  const tasks = flags.tasks || (split === 'tb2-regress' ? TB2_REGRESSION_TASKS.join(',') : null)
  const trials = Math.max(1, Number(flags.trials || 1))
  const timeout = flags.timeout != null ? Number(flags.timeout) : null
  const maxTimeout = flags['max-timeout'] != null ? Number(flags['max-timeout']) : null
  const dshBin = flags.dsh || 'dsh'
  const runtime = {
    ...DEFAULT_RUNTIME,
    baseURL: flags['base-url'] || DEFAULT_RUNTIME.baseURL,
  }

  let baseScores = null
  let baseLabel = null
  if (flags.baseline) {
    const baseRun = loadRun(paths.runsDir, flags.baseline) || loadRun(paths.heldoutRunsDir, flags.baseline)
    if (!baseRun) {
      console.error(`Baseline run not found: ${flags.baseline}`)
      process.exit(1)
    }
    baseScores = baseRun.scores
    baseLabel = baseRun.runId
  }

  let tempSeed = null
  try {
    const targetDir = candDir || (tempSeed = ensureBaselineSeedDir(REPO_ROOT))
    console.log(`=== Fast Regression Suite [split=${split}, trials=${trials}${baseLabel ? `, baseline=${baseLabel}` : ''}] ===`)
    const res = await runMultiTrialEval(
      {
        candidateDir: targetDir,
        split,
        label: flags.label || 'regress',
        parentId: baseLabel,
        proposer: flags.proposer || 'manual',
        tasks,
        timeout,
        maxTimeout,
        dshBin,
        hypothesis: `Regression verification on ${split} (k=${trials}${baseLabel ? `, baseline=${baseLabel}` : ''}).\n`,
        runtime,
      },
      trials,
    )
    if (!res.ok) process.exit(1)

    const policy = buildPolicyFromFlags(flags, {
      minPassRate: baseScores ? null : 1.0,
      checkZeroNoise: true,
    })
    const report = evaluateRegressionGate(res.agg, baseScores, policy)
    console.log('\n' + formatRegressionReport(report))

    const lastRun = res.runs[res.runs.length - 1]
    if (lastRun?.runDir) {
      writeFileSync(join(lastRun.runDir, 'regression.json'), JSON.stringify(report, null, 2) + '\n', 'utf8')
    }
    if (!report.ok) process.exit(1)
  } finally {
    if (tempSeed) rmSync(tempSeed, { recursive: true, force: true })
  }
}

async function cmdPromote(positional, flags) {
  const runId = positional[0]
  if (!runId) {
    console.error('Usage: mh promote <runId> [--baseline <baseRunId>] [--split heldout|heldout2|tb2-heldout] [--trials K] [--with-regress] [--apply]')
    process.exit(2)
  }
  const paths = ensureStoreDirs(REPO_ROOT)
  const candRun = loadRun(paths.runsDir, runId)
  if (!candRun) {
    console.error(`Train run not found: ${runId}`)
    process.exit(1)
  }
  const runtime = {
    ...DEFAULT_RUNTIME,
    baseURL: flags['base-url'] || DEFAULT_RUNTIME.baseURL,
  }
  const inferredSplit = String(candRun.manifest?.split || '').startsWith('tb2-') ? 'tb2-heldout' : 'heldout'
  const split = flags.split || inferredSplit
  const tasks = flags.tasks || null
  const trials = Math.max(1, Number(flags.trials || 1))
  const timeout = flags.timeout != null ? Number(flags.timeout) : null
  const maxTimeout = flags['max-timeout'] != null ? Number(flags['max-timeout']) : null
  const dshBin = flags.dsh || 'dsh'

  console.log(`=== Blind Held-out Promotion Gate for ${runId} (split=${split}, trials=${trials}) ===`)
  const candHeld = await runMultiTrialEval(
    {
      candidateDir: join(candRun.dir, 'harness'),
      split,
      label: `heldout-${runId}`,
      parentId: runId,
      proposer: candRun.manifest.proposer,
      tasks,
      timeout,
      maxTimeout,
      dshBin,
      hypothesis: `Held-out generalization verification (${split}, k=${trials}) for train candidate ${runId}.\n`,
      runtime,
    },
    trials,
  )
  if (!candHeld.ok) process.exit(1)

  let baseHeld = null
  if (flags.baseline) {
    const baseRun = loadRun(paths.runsDir, flags.baseline)
    if (!baseRun) {
      console.error(`Baseline train run not found: ${flags.baseline}`)
      process.exit(1)
    }
    console.log(`\n=== Evaluating Baseline ${flags.baseline} on Same Held-out Split (${split}, k=${trials}) ===`)
    baseHeld = await runMultiTrialEval(
      {
        candidateDir: join(baseRun.dir, 'harness'),
        split,
        label: `heldout-${flags.baseline}`,
        parentId: flags.baseline,
        proposer: baseRun.manifest.proposer,
        tasks,
        timeout,
        maxTimeout,
        dshBin,
        hypothesis: `Held-out reference evaluation (${split}, k=${trials}) for baseline ${flags.baseline}.\n`,
        runtime,
      },
      trials,
    )
    if (!baseHeld.ok) process.exit(1)
  }

  const policy = buildPolicyFromFlags(flags, { checkZeroNoise: false })
  const heldoutReport = evaluateRegressionGate(candHeld.agg, baseHeld ? baseHeld.agg : null, policy)
  console.log('\n' + formatRegressionReport(heldoutReport))
  let passedGate = heldoutReport.ok

  // Optional fast regression guardrail check before --apply
  if (passedGate && flags['with-regress']) {
    console.log(`\n=== Running Fast Regression Suite Before Promotion ===`)
    const regBase = flags.baseline ? loadRun(paths.runsDir, flags.baseline)?.scores : null
    const regCand = await runMultiTrialEval(
      {
        candidateDir: join(candRun.dir, 'harness'),
        split: 'tb2-regress',
        label: `regress-${runId}`,
        parentId: runId,
        proposer: candRun.manifest.proposer,
        tasks: TB2_REGRESSION_TASKS.join(','),
        timeout,
        maxTimeout,
        dshBin,
        hypothesis: `Fast regression guardrail before promoting ${runId}.\n`,
        runtime,
      },
      trials,
    )
    if (!regCand.ok) process.exit(1)
    const regReport = evaluateRegressionGate(
      regCand.agg,
      regBase,
      buildPolicyFromFlags(flags, { minPassRate: regBase ? null : 1.0, checkZeroNoise: true }),
    )
    console.log('\n' + formatRegressionReport(regReport))
    if (!regReport.ok) passedGate = false
  }

  if (flags.apply) {
    if (!passedGate) {
      console.error('Refusing --apply because multi-axis promotion/regression gate did not pass.')
      process.exit(1)
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    cpSync(join(candRun.dir, 'harness', 'index.js'), join(REPO_ROOT, 'index.js'))
    cpSync(join(candRun.dir, 'harness', 'preset.yml'), join(REPO_ROOT, 'presets', 'minimal-local-30b-headless.yml'))
    const livePluginDir = join(homedir(), '.dsh', 'plugins', 'dsh-27b-verify-hook')
    if (existsSync(livePluginDir)) {
      const backupDir = join(homedir(), '.dsh', 'backups', `verify-hook-${stamp}`)
      mkdirSync(backupDir, { recursive: true })
      if (existsSync(join(livePluginDir, 'index.js'))) {
        cpSync(join(livePluginDir, 'index.js'), join(backupDir, 'index.js'))
      }
      cpSync(join(REPO_ROOT, 'index.js'), join(livePluginDir, 'index.js'))
      console.log(`APPLIED to repo & live plugin (${livePluginDir}); previous live index.js backed up to ${backupDir}`)
    } else {
      console.log(`APPLIED to repo (${REPO_ROOT})`)
    }
  }
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2)
  const { positional, flags } = parseCliArgs(rest)

  switch (cmd) {
    case 'init':
      return cmdInit()
    case 'audit':
      return cmdAudit(positional)
    case 'eval':
      return cmdEval(flags)
    case 'frontier':
      return cmdFrontier(flags)
    case 'list':
    case 'top':
      return cmdList(flags, positional)
    case 'diff':
      return cmdDiff(positional, flags)
    case 'failures':
      return cmdFailures(positional, flags)
    case 'trace':
      return cmdTrace(positional, flags)
    case 'evolve':
      return cmdEvolve(flags)
    case 'regress':
      return cmdRegress(flags)
    case 'promote':
      return cmdPromote(positional, flags)
    default:
      console.log(`Meta-Harness CLI (arXiv:2603.28052) for dsh-27b-verify-hook

Usage:
  node meta-harness/mh.mjs init
  node meta-harness/mh.mjs audit <candidateDir>
  node meta-harness/mh.mjs eval [--candidate <dir>] [--split train|heldout] [--tasks H1,H2,...] [--label name]
  node meta-harness/mh.mjs frontier [--json]
  node meta-harness/mh.mjs list [topK]
  node meta-harness/mh.mjs diff <runA> <runB> [--no-code]
  node meta-harness/mh.mjs failures <runId> [--task H3] [--json]
  node meta-harness/mh.mjs trace <runId> <taskId> [--step N] [--errors-only] [--tail N]
  node meta-harness/mh.mjs evolve [--iterations 2] [--proposer claude|codex|dsh] [--tasks H1,H2,H3,H4,H7,H8]
  node meta-harness/mh.mjs regress [--candidate <dir>] [--baseline <baseRunId>] [--split tb2-regress] [--trials K]
  node meta-harness/mh.mjs promote <runId> [--baseline <baseRunId>] [--split heldout|heldout2|tb2-heldout] [--trials K] [--with-regress] [--apply]`)
      process.exit(cmd ? 2 : 0)
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
