/**
 * Multi-axis regression gating & multi-trial (pass@k / pass^k) aggregation
 * for coding-agent harnesses (Anthropic evals + Meta-Harness standard).
 */

export const TB2_REGRESSION_TASKS = [
  'db-wal-recovery',
  'cancel-async-tasks',
  'git-leak-recovery',
  'llm-inference-batching-scheduler',
]

export const ZERO_NOISE_NOTICES = [
  'pace',
  'preStopVerify',
  'loopHint',
  'postErrorStall',
  'recovery',
]

export const DEFAULT_REGRESSION_POLICY = {
  maxPassToFail: 0,
  minPassRate: null, // optional absolute floor (e.g. 1.0 for strict regression suite without baseline)
  maxLatencyRegressionPct: 20,
  latencyFloorSec: 15,
  maxTokenRegressionPct: 20,
  tokenFloor: 20000,
  maxStepRegressionPct: 20,
  stepFloor: 3,
  maxToolErrorDelta: 0,
  maxRepetitionDelta: 0,
  maxTruncationDelta: 0,
  maxCacheDropPct: 10,
  checkZeroNoise: true,
  zeroNoiseMaxSteps: 14,
}

function avg(arr) {
  if (!arr.length) return 0
  return arr.reduce((a, b) => a + b, 0) / arr.length
}

function round(n, digits = 2) {
  const f = 10 ** digits
  return Math.round(n * f) / f
}

/**
 * Aggregate 1..k trial score summaries (same task set) into per-task pass@k / pass^k
 * and macro efficiency metrics.
 */
export function aggregateTrials(trialScoresList) {
  const trials = Array.isArray(trialScoresList) ? trialScoresList.filter(Boolean) : []
  const k = trials.length
  if (k === 0) {
    return {
      trials: 0,
      tasks: [],
      passRate: 0,
      passAtK: 0,
      passPowK: 0,
      elapsedS: 0,
      steps: 0,
      totalTokens: 0,
      totalToolErrors: 0,
      repetitionHits: 0,
      maxTokensHits: 0,
      avgCachePct: 0,
      perTask: {},
      results: [],
    }
  }

  const taskIds = []
  const byTask = new Map()
  for (const s of trials) {
    for (const r of s.results || []) {
      const id = r.id || r.name
      if (!byTask.has(id)) {
        byTask.set(id, [])
        taskIds.push(id)
      }
      byTask.get(id).push(r)
    }
  }

  const perTask = {}
  let atKCount = 0
  let powKCount = 0

  for (const id of taskIds) {
    const rows = byTask.get(id)
    const passCount = rows.filter((r) => (r.total > 0 ? r.passed >= r.total : r.passed > 0)).length
    const rate = passCount / rows.length
    const passedAny = passCount >= 1
    const passedAll = passCount === rows.length
    if (passedAny) atKCount += 1
    if (passedAll) powKCount += 1

    // Sum notices across trials for noise checking
    const noticeTotals = {}
    for (const r of rows) {
      for (const [nk, nv] of Object.entries(r.notices || {})) {
        noticeTotals[nk] = (noticeTotals[nk] || 0) + Number(nv || 0)
      }
    }

    perTask[id] = {
      id,
      trials: rows.length,
      passCount,
      passRate: round(rate, 4),
      passedAny,
      passedAll,
      elapsedS: round(avg(rows.map((r) => Number(r.elapsedS || 0))), 1),
      steps: round(avg(rows.map((r) => Number(r.steps || 0))), 1),
      totalTokens: Math.round(avg(rows.map((r) => Number(r.totalTokens || 0)))),
      totalToolErrors: rows.reduce((a, r) => a + Number(r.totalToolErrors || 0), 0),
      repetitionHits: rows.reduce((a, r) => a + Number(r.repetitionHits || 0), 0),
      maxTokensHits: rows.reduce((a, r) => a + Number(r.maxTokensHits || 0), 0),
      cachePct: round(avg(rows.map((r) => Number(r.cachePct || 0))), 1),
      notices: noticeTotals,
      rows,
    }
  }

  const taskList = Object.values(perTask)
  const meanPassRate = round(avg(trials.map((s) => Number(s.passRate || 0))), 4)
  const totalElapsedS = round(avg(trials.map((s) => Number(s.elapsedS || 0))), 1)
  const totalSteps = round(avg(trials.map((s) => Number(s.steps || 0))), 1)
  const totalTokens = Math.round(avg(trials.map((s) => Number(s.totalTokens || 0))))
  const totalToolErrors = round(avg(trials.map((s) => Number(s.totalToolErrors || 0))), 2)
  const repetitionHits = round(
    avg(trials.map((s) => (s.results || []).reduce((a, r) => a + Number(r.repetitionHits || 0), 0))),
    2,
  )
  const maxTokensHits = round(
    avg(trials.map((s) => (s.results || []).reduce((a, r) => a + Number(r.maxTokensHits || 0), 0))),
    2,
  )
  const avgCachePct = round(avg(taskList.map((t) => t.cachePct)), 1)

  return {
    trials: k,
    tasks: taskIds,
    passRate: meanPassRate,
    passAtK: taskIds.length ? round(atKCount / taskIds.length, 4) : 0,
    passPowK: taskIds.length ? round(powKCount / taskIds.length, 4) : 0,
    elapsedS: totalElapsedS,
    steps: totalSteps,
    totalTokens,
    totalToolErrors,
    repetitionHits,
    maxTokensHits,
    avgCachePct,
    perTask,
    results: trials[trials.length - 1]?.results || [],
  }
}

/**
 * Filter a raw scores summary (or already aggregated object) to only a subset of task IDs,
 * so a subset regression run can be fairly compared against a larger baseline run (e.g. 4-of-8 TB2).
 */
export function sliceScoresToTasks(scoresOrAgg, taskIds) {
  if (!scoresOrAgg) return null
  const want = new Set(taskIds)
  if (scoresOrAgg.perTask && scoresOrAgg.trials) {
    // Re-aggregate from rows restricted to want
    const matched = Object.values(scoresOrAgg.perTask).filter((t) => want.has(t.id))
    if (matched.length === 0) return null
    const k = scoresOrAgg.trials
    const synthTrials = Array.from({ length: k }, (_, i) => {
      const results = matched.map((t) => t.rows[i] || t.rows[0]).filter(Boolean)
      const passed = results.reduce((a, r) => a + Number(r.passed || 0), 0)
      const total = results.reduce((a, r) => a + Number(r.total || 0), 0)
      return {
        tasks: results.map((r) => r.id),
        passed,
        total,
        passRate: total > 0 ? passed / total : 0,
        elapsedS: results.reduce((a, r) => a + Number(r.elapsedS || 0), 0),
        steps: results.reduce((a, r) => a + Number(r.steps || 0), 0),
        totalTokens: results.reduce((a, r) => a + Number(r.totalTokens || 0), 0),
        totalToolErrors: results.reduce((a, r) => a + Number(r.totalToolErrors || 0), 0),
        results,
      }
    })
    return aggregateTrials(synthTrials)
  }
  const results = (scoresOrAgg.results || []).filter((r) => want.has(r.id || r.name))
  if (results.length === 0) return null
  const passed = results.reduce((a, r) => a + Number(r.passed || 0), 0)
  const total = results.reduce((a, r) => a + Number(r.total || 0), 0)
  return aggregateTrials([
    {
      tasks: results.map((r) => r.id || r.name),
      passed,
      total,
      passRate: total > 0 ? passed / total : 0,
      elapsedS: results.reduce((a, r) => a + Number(r.elapsedS || 0), 0),
      steps: results.reduce((a, r) => a + Number(r.steps || 0), 0),
      totalTokens: results.reduce((a, r) => a + Number(r.totalTokens || 0), 0),
      totalToolErrors: results.reduce((a, r) => a + Number(r.totalToolErrors || 0), 0),
      results,
    },
  ])
}

/**
 * Evaluate candidate against optional baseline across 5 regression axes:
 *  1. Accuracy & per-task Pass->Fail flips (+ pass^k consistency when trials > 1)
 *  2. Efficiency margins (elapsedS, totalTokens, steps)
 *  3. Orchestration stability (tool errors, repetitions, truncations)
 *  4. Zero-noise invariant on fast passing tasks
 *  5. KV cache hit rate preservation
 */
export function evaluateRegressionGate(candInput, baseInput = null, rawPolicy = {}) {
  const policy = { ...DEFAULT_REGRESSION_POLICY, ...rawPolicy }
  const cand = candInput?.perTask ? candInput : aggregateTrials([candInput])
  const base = baseInput ? sliceScoresToTasks(baseInput, cand.tasks) : null

  const violations = []
  const warnings = []
  const passToFail = []
  const failToPass = []
  const noisyFastTasks = []

  // 1a. Absolute accuracy floor (if configured)
  if (policy.minPassRate != null && cand.passRate < policy.minPassRate) {
    violations.push({
      axis: 'accuracy',
      message: `passRate ${(cand.passRate * 100).toFixed(1)}% < required floor ${(policy.minPassRate * 100).toFixed(1)}%`,
    })
  }
  if (cand.trials > 1 && policy.minPassPowK != null && cand.passPowK < policy.minPassPowK) {
    violations.push({
      axis: 'consistency',
      message: `pass^${cand.trials} ${(cand.passPowK * 100).toFixed(1)}% < required floor ${(policy.minPassPowK * 100).toFixed(1)}%`,
    })
  }

  // 1b. Baseline-relative comparisons (on shared tasks)
  if (base && base.tasks.length > 0) {
    const shared = cand.tasks.filter((id) => base.perTask[id])
    for (const id of shared) {
      const cT = cand.perTask[id]
      const bT = base.perTask[id]
      if (bT.passRate >= 1 && cT.passRate < 1) {
        passToFail.push({ id, base: bT.passRate, cand: cT.passRate })
      } else if (bT.passRate < 1 && cT.passRate >= 1) {
        failToPass.push({ id, base: bT.passRate, cand: cT.passRate })
      }
    }

    if (cand.passRate < base.passRate) {
      violations.push({
        axis: 'accuracy',
        message: `passRate regressed: ${(base.passRate * 100).toFixed(1)}% -> ${(cand.passRate * 100).toFixed(1)}%`,
      })
    }
    if (passToFail.length > policy.maxPassToFail) {
      violations.push({
        axis: 'pass-to-fail',
        message: `${passToFail.length} Pass->Fail flip(s) (max ${policy.maxPassToFail}): ${passToFail.map((x) => x.id).join(', ')}`,
      })
    }
    if (cand.trials > 1 && base.trials > 1 && cand.passPowK < base.passPowK) {
      violations.push({
        axis: 'consistency',
        message: `pass^${cand.trials} regressed: ${(base.passPowK * 100).toFixed(1)}% -> ${(cand.passPowK * 100).toFixed(1)}%`,
      })
    }

    // 2. Efficiency margins (with small absolute floor to ignore trivial noise on fast suites)
    const maxAllowedS = Math.max(
      base.elapsedS * (1 + policy.maxLatencyRegressionPct / 100),
      base.elapsedS + policy.latencyFloorSec,
    )
    if (base.elapsedS > 0 && cand.elapsedS > maxAllowedS) {
      const pct = (((cand.elapsedS - base.elapsedS) / base.elapsedS) * 100).toFixed(1)
      violations.push({
        axis: 'latency',
        message: `elapsedS regressed +${pct}% (${base.elapsedS}s -> ${cand.elapsedS}s, limit ${round(maxAllowedS, 1)}s)`,
      })
    }

    const maxAllowedTok = Math.max(
      base.totalTokens * (1 + policy.maxTokenRegressionPct / 100),
      base.totalTokens + policy.tokenFloor,
    )
    if (base.totalTokens > 0 && cand.totalTokens > maxAllowedTok) {
      const pct = (((cand.totalTokens - base.totalTokens) / base.totalTokens) * 100).toFixed(1)
      violations.push({
        axis: 'tokens',
        message: `totalTokens regressed +${pct}% (${base.totalTokens} -> ${cand.totalTokens}, limit ${Math.round(maxAllowedTok)})`,
      })
    }

    const maxAllowedSteps = Math.max(
      base.steps * (1 + policy.maxStepRegressionPct / 100),
      base.steps + policy.stepFloor,
    )
    if (base.steps > 0 && cand.steps > maxAllowedSteps) {
      const pct = (((cand.steps - base.steps) / base.steps) * 100).toFixed(1)
      violations.push({
        axis: 'steps',
        message: `steps regressed +${pct}% (${base.steps} -> ${cand.steps}, limit ${round(maxAllowedSteps, 1)})`,
      })
    }

    // 3. Orchestration stability
    if (cand.totalToolErrors > base.totalToolErrors + policy.maxToolErrorDelta) {
      violations.push({
        axis: 'tool-errors',
        message: `totalToolErrors increased (${base.totalToolErrors} -> ${cand.totalToolErrors})`,
      })
    }
    if (cand.repetitionHits > base.repetitionHits + policy.maxRepetitionDelta) {
      violations.push({
        axis: 'repetition',
        message: `repetitionHits increased (${base.repetitionHits} -> ${cand.repetitionHits})`,
      })
    }
    if (cand.maxTokensHits > base.maxTokensHits + policy.maxTruncationDelta) {
      violations.push({
        axis: 'truncation',
        message: `maxTokensHits increased (${base.maxTokensHits} -> ${cand.maxTokensHits})`,
      })
    }

    // 5. KV cache hit-rate guard
    if (base.avgCachePct > 0 && cand.avgCachePct < base.avgCachePct - policy.maxCacheDropPct) {
      violations.push({
        axis: 'kv-cache',
        message: `avgCachePct dropped (${base.avgCachePct}% -> ${cand.avgCachePct}%, max drop ${policy.maxCacheDropPct}pp)`,
      })
    }
  } else {
    // No baseline: still flag non-zero repetitions or truncations as warnings
    if (cand.repetitionHits > 0) {
      warnings.push({ axis: 'repetition', message: `repetitionHits=${cand.repetitionHits}` })
    }
    if (cand.maxTokensHits > 0) {
      warnings.push({ axis: 'truncation', message: `maxTokensHits=${cand.maxTokensHits}` })
    }
  }

  // 4. Zero-noise invariant on fast passing tasks
  if (policy.checkZeroNoise) {
    for (const t of Object.values(cand.perTask)) {
      if (t.passRate >= 1 && t.steps <= policy.zeroNoiseMaxSteps) {
        const badNotices = ZERO_NOISE_NOTICES.filter((k) => Number(t.notices?.[k] || 0) > 0)
        if (badNotices.length > 0) {
          noisyFastTasks.push({ id: t.id, steps: t.steps, notices: badNotices })
        }
      }
    }
    if (noisyFastTasks.length > 0) {
      violations.push({
        axis: 'zero-noise',
        message: `protective hook fired on fast passing task(s): ${noisyFastTasks.map((x) => `${x.id}(${x.notices.join(',')})`).join('; ')}`,
      })
    }
  }

  return {
    ok: violations.length === 0,
    policy,
    candidate: {
      trials: cand.trials,
      tasks: cand.tasks,
      passRate: cand.passRate,
      passAtK: cand.passAtK,
      passPowK: cand.passPowK,
      elapsedS: cand.elapsedS,
      steps: cand.steps,
      totalTokens: cand.totalTokens,
      totalToolErrors: cand.totalToolErrors,
      repetitionHits: cand.repetitionHits,
      maxTokensHits: cand.maxTokensHits,
      avgCachePct: cand.avgCachePct,
    },
    baseline: base
      ? {
          trials: base.trials,
          tasks: base.tasks,
          passRate: base.passRate,
          passAtK: base.passAtK,
          passPowK: base.passPowK,
          elapsedS: base.elapsedS,
          steps: base.steps,
          totalTokens: base.totalTokens,
          totalToolErrors: base.totalToolErrors,
          repetitionHits: base.repetitionHits,
          maxTokensHits: base.maxTokensHits,
          avgCachePct: base.avgCachePct,
        }
      : null,
    passToFail,
    failToPass,
    noisyFastTasks,
    violations,
    warnings,
  }
}

export function formatRegressionReport(report) {
  const c = report.candidate
  const b = report.baseline
  const lines = []
  lines.push(`=== Multi-Axis Regression Gate: ${report.ok ? 'PASS' : 'REJECTED'} ===`)
  const kStr = c.trials > 1 ? ` | pass@${c.trials}=${(c.passAtK * 100).toFixed(1)}% pass^${c.trials}=${(c.passPowK * 100).toFixed(1)}%` : ''
  lines.push(
    `Candidate (${c.tasks.length} tasks, k=${c.trials}): passRate=${(c.passRate * 100).toFixed(1)}%${kStr} | ${c.elapsedS}s | steps=${c.steps} | tokens=${c.totalTokens} | toolErr=${c.totalToolErrors} | cache=${c.avgCachePct}%`,
  )
  if (b) {
    lines.push(
      `Baseline  (${b.tasks.length} tasks, k=${b.trials}): passRate=${(b.passRate * 100).toFixed(1)}% | ${b.elapsedS}s | steps=${b.steps} | tokens=${b.totalTokens} | toolErr=${b.totalToolErrors} | cache=${b.avgCachePct}%`,
    )
    lines.push(
      `Flips: Pass->Fail=${report.passToFail.length}${report.passToFail.length ? ' [' + report.passToFail.map((x) => x.id).join(',') + ']' : ''} | Fail->Pass=${report.failToPass.length}${report.failToPass.length ? ' [' + report.failToPass.map((x) => x.id).join(',') + ']' : ''}`,
    )
  }
  if (report.violations.length > 0) {
    lines.push('Violations:')
    for (const v of report.violations) lines.push(`  - [${v.axis}] ${v.message}`)
  }
  if (report.warnings.length > 0) {
    lines.push('Warnings:')
    for (const w of report.warnings) lines.push(`  - [${w.axis}] ${w.message}`)
  }
  return lines.join('\n')
}
