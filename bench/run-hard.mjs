#!/usr/bin/env node
/**
 * Modular Hard Benchmark Suite (Train H1..H4,H7..H8 / Held-out H5..H6,H9..H10)
 *
 * Usage:
 *   node bench/run-hard.mjs --patch /path/to/patch.yml --label v3-base [--split train|heldout|all] [--tasks H1,H2,...] [--timeout 240] [--save-logs /tmp/logs] [--json-out /tmp/scores.json]
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { analyzeLogText } from '../scripts/analyze-logs.mjs'
import { HELDOUT_TASKS } from './tasks-heldout.mjs'
import { TRAIN_TASKS } from './tasks-train.mjs'
import { HARD2_TRAIN_TASKS } from './tasks-hard2-train.mjs'
import { HARD2_HELDOUT_TASKS } from './tasks-hard2-heldout.mjs'

export const ALL_TASKS = {
  ...TRAIN_TASKS,
  ...HELDOUT_TASKS,
  ...HARD2_TRAIN_TASKS,
  ...HARD2_HELDOUT_TASKS,
}

function parseArgs(argv) {
  const opts = {
    patch: '',
    label: 'hard-run',
    timeout: 240,
    split: '',
    tasks: [],
    dshBin: 'dsh',
    saveLogs: '',
    jsonOut: '',
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--patch') opts.patch = argv[++i]
    else if (a === '--label') opts.label = argv[++i]
    else if (a === '--timeout') opts.timeout = Number(argv[++i])
    else if (a === '--split') opts.split = argv[++i]
    else if (a === '--tasks') opts.tasks = argv[++i].split(',').map((s) => s.trim()).filter(Boolean)
    else if (a === '--dsh') opts.dshBin = argv[++i]
    else if (a === '--save-logs') opts.saveLogs = argv[++i]
    else if (a === '--json-out') opts.jsonOut = argv[++i]
  }
  if (!opts.patch) {
    console.error('Missing --patch <path-to-yml>')
    process.exit(2)
  }
  if (opts.tasks.length === 0) {
    if (opts.split === 'train') opts.tasks = Object.keys(TRAIN_TASKS)
    else if (opts.split === 'heldout') opts.tasks = Object.keys(HELDOUT_TASKS)
    else if (opts.split === 'train2') opts.tasks = Object.keys(HARD2_TRAIN_TASKS)
    else if (opts.split === 'heldout2') opts.tasks = Object.keys(HARD2_HELDOUT_TASKS)
    else if (opts.split === 'all2') opts.tasks = [...Object.keys(HARD2_TRAIN_TASKS), ...Object.keys(HARD2_HELDOUT_TASKS)]
    else if (opts.split === 'all') opts.tasks = Object.keys(ALL_TASKS)
    else opts.tasks = ['H1', 'H2', 'H3', 'H4', 'H5', 'H6']
  }
  return opts
}

export function runHardBenchmark(opts) {
  const workRoot = mkdtempSync(join(tmpdir(), `dsh-hard-${opts.label.replace(/[^a-zA-Z0-9._-]/g, '_')}-`))
  if (opts.saveLogs) mkdirSync(opts.saveLogs, { recursive: true })
  const results = []

  console.log(`=== Hard Benchmark [${opts.label}] patch=${opts.patch} tasks=${opts.tasks.join(',')} ===`)

  try {
    for (const id of opts.tasks) {
      const task = ALL_TASKS[id]
      if (!task) {
        console.error(`Unknown task id: ${id}`)
        continue
      }
      const taskDir = join(workRoot, task.name)
      mkdirSync(taskDir, { recursive: true })
      task.setup(taskDir)

      const t0 = Date.now()
      const run = spawnSync(
        opts.dshBin,
        ['--profile', 'headless', '--patch', opts.patch, '--permission-mode', 'danger-full-access', '--json', task.prompt],
        {
          cwd: taskDir,
          env: { ...process.env, DSH_HOOK_TRACE: '1', DSH_TURN_BUDGET_S: String(opts.timeout) },
          encoding: 'utf8',
          timeout: opts.timeout * 1000,
          maxBuffer: 25 * 1024 * 1024,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      )
      const elapsedS = Number(((Date.now() - t0) / 1000).toFixed(1))
      const stdout = run.stdout || ''
      const stderr = run.stderr || ''
      const stats = analyzeLogText(stderr ? `${stdout}\n${stderr}` : stdout, task.name)
      const score = task.verify(taskDir)
      const editErrs = stats.toolErrors.edit || 0
      const totalToolErrors = Object.values(stats.toolErrors).reduce((a, b) => a + b, 0)
      const totalCalls = Object.values(stats.tools).reduce((a, b) => a + b, 0)
      const timedOut =
        run.error?.code === 'ETIMEDOUT' || run.signal === 'SIGTERM' || run.signal === 'SIGKILL'

      const entry = {
        id,
        split: task.split,
        name: task.name,
        elapsedS,
        passed: score.passed,
        total: score.total,
        passRate: score.total > 0 ? Number((score.passed / score.total).toFixed(4)) : 0,
        detail: score.detail || '',
        steps: stats.steps,
        calls: totalCalls,
        editErrs,
        totalToolErrors,
        toolErrors: stats.toolErrors,
        tools: stats.tools,
        inputTokens: stats.inTokens || 0,
        outputTokens: stats.outTokens || 0,
        totalTokens: stats.totalTokens || ((stats.inTokens || 0) + (stats.outTokens || 0)),
        cacheRead: stats.cacheTokens || 0,
        cachePct: ((stats.inTokens || 0) + (stats.cacheTokens || 0)) > 0 ? Number((((stats.cacheTokens || 0) / ((stats.inTokens || 0) + (stats.cacheTokens || 0))) * 100).toFixed(1)) : 0,
        repetitionHits: stats.repetitionHits,
        maxTokensHits: stats.maxTokensHits,
        maxBashStreak: stats.maxUnmodifiedBashStreak || 0,
        notices: stats.notices,
        finalReason: stats.finalReason,
        exitCode: run.status,
        timedOut,
      }
      results.push(entry)

      if (opts.saveLogs) {
        writeFileSync(join(opts.saveLogs, `${id}_${task.name}.ndjson`), stdout, 'utf8')
        if (stderr) writeFileSync(join(opts.saveLogs, `${id}_${task.name}.stderr`), stderr, 'utf8')
        writeFileSync(join(opts.saveLogs, `${id}_${task.name}.verify.json`), JSON.stringify(entry, null, 2) + '\n', 'utf8')
      }

      const n = stats.notices
      console.log(
        `  [${task.split}] ${id} (${task.name}): ${score.passed}/${score.total} | ${elapsedS}s | steps=${stats.steps} calls=${totalCalls} editErr=${editErrs} rep=${stats.repetitionHits} maxTok=${stats.maxTokensHits} to=${timedOut ? 1 : 0} | notices(chk=${n.autoCheck},heal=${n.editHeal},loop=${n.loopHint},miss=${n.missingArtifact + n.missingDep},adapt=${n.failureAdapt},stall=${n.postErrorStall},rec=${n.recovery})`,
      )
      if (score.passed < score.total && score.detail) {
        console.log(`      FAIL_DETAIL: ${score.detail}`)
      }
    }

    const splits = {}
    for (const split of ['train', 'heldout']) {
      const subset = results.filter((r) => r.split === split)
      if (subset.length === 0) continue
      const passed = subset.reduce((a, r) => a + r.passed, 0)
      const total = subset.reduce((a, r) => a + r.total, 0)
      const elapsedS = Number(subset.reduce((a, r) => a + r.elapsedS, 0).toFixed(1))
      const steps = subset.reduce((a, r) => a + r.steps, 0)
      const calls = subset.reduce((a, r) => a + r.calls, 0)
      const totalTokens = subset.reduce((a, r) => a + r.totalTokens, 0)
      const totalToolErrors = subset.reduce((a, r) => a + r.totalToolErrors, 0)
      splits[split] = {
        passed,
        total,
        passRate: total > 0 ? Number((passed / total).toFixed(4)) : 0,
        elapsedS,
        steps,
        calls,
        totalTokens,
        totalToolErrors,
      }
      console.log(`SPLIT [${split}]: ${passed}/${total} passed | time=${elapsedS}s | steps=${steps} | calls=${calls}`)
    }

    const totPass = results.reduce((a, r) => a + r.passed, 0)
    const totMax = results.reduce((a, r) => a + r.total, 0)
    const totTime = Number(results.reduce((a, r) => a + r.elapsedS, 0).toFixed(1))
    const totSteps = results.reduce((a, r) => a + r.steps, 0)
    const totCalls = results.reduce((a, r) => a + r.calls, 0)
    const totTokens = results.reduce((a, r) => a + r.totalTokens, 0)
    const totToolErrors = results.reduce((a, r) => a + r.totalToolErrors, 0)
    const summary = {
      label: opts.label,
      timestamp: new Date().toISOString(),
      tasks: opts.tasks,
      passed: totPass,
      total: totMax,
      passRate: totMax > 0 ? Number((totPass / totMax).toFixed(4)) : 0,
      elapsedS: totTime,
      steps: totSteps,
      calls: totCalls,
      totalTokens: totTokens,
      totalToolErrors: totToolErrors,
      splits,
      results,
    }
    console.log(`\nSUMMARY [${opts.label}]: ${totPass}/${totMax} passed | total=${totTime}s | steps=${totSteps} | calls=${totCalls}`)
    if (opts.jsonOut) {
      mkdirSync(dirname(opts.jsonOut), { recursive: true })
      writeFileSync(opts.jsonOut, JSON.stringify(summary, null, 2) + '\n', 'utf8')
    }
    return summary
  } finally {
    rmSync(workRoot, { recursive: true, force: true })
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runHardBenchmark(parseArgs(process.argv.slice(2)))
}
