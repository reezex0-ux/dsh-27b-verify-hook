import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function sha256File(path) {
  if (!existsSync(path)) return null
  return createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 12)
}

export function getStorePaths(repoRoot) {
  const mhRoot = join(repoRoot, 'meta-harness')
  const storeRoot = join(mhRoot, 'store')
  const runsDir = join(storeRoot, 'runs')
  const frontierPath = join(storeRoot, 'frontier.json')
  const heldoutRoot = join(mhRoot, 'heldout')
  const heldoutRunsDir = join(heldoutRoot, 'runs')
  return { mhRoot, storeRoot, runsDir, frontierPath, heldoutRoot, heldoutRunsDir }
}

export function ensureStoreDirs(repoRoot) {
  const p = getStorePaths(repoRoot)
  mkdirSync(p.runsDir, { recursive: true })
  mkdirSync(p.heldoutRunsDir, { recursive: true })
  return p
}

export function nextRunId(runsDir, label = 'cand') {
  const existing = existsSync(runsDir) ? readdirSync(runsDir).filter((d) => /^run-\d+/.test(d)) : []
  let maxNum = -1
  for (const d of existing) {
    const m = d.match(/^run-(\d+)/)
    if (m) maxNum = Math.max(maxNum, Number(m[1]))
  }
  const next = String(maxNum + 1).padStart(3, '0')
  const slug = String(label || 'cand')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  return `run-${next}-${slug || 'cand'}`
}

export function loadRun(runsDir, runId) {
  const dir = join(runsDir, runId)
  const manifestPath = join(dir, 'manifest.json')
  const scoresPath = join(dir, 'scores.json')
  if (!existsSync(manifestPath) || !existsSync(scoresPath)) return null
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const scores = JSON.parse(readFileSync(scoresPath, 'utf8'))
  const hypothesisPath = join(dir, 'hypothesis.md')
  const hypothesis = existsSync(hypothesisPath) ? readFileSync(hypothesisPath, 'utf8') : ''
  return { runId, dir, manifest, scores, hypothesis }
}

export function listRuns(runsDir) {
  if (!existsSync(runsDir)) return []
  const ids = readdirSync(runsDir).sort()
  const out = []
  for (const id of ids) {
    const r = loadRun(runsDir, id)
    if (r) out.push(r)
  }
  return out
}

export function summarizeRunRow(run) {
  const s = run.scores
  const m = run.manifest
  return {
    runId: run.runId,
    parentId: m.parentId || null,
    label: m.label || '',
    proposer: m.proposer || 'manual',
    split: m.split || 'train',
    tasksKey: (s.tasks || []).slice().sort().join(','),
    passed: s.passed,
    total: s.total,
    passRate: s.passRate,
    elapsedS: s.elapsedS,
    steps: s.steps,
    calls: s.calls,
    totalTokens: s.totalTokens || 0,
    totalToolErrors: s.totalToolErrors || 0,
    createdAt: m.createdAt,
  }
}

/**
 * Multi-objective Pareto frontier:
 *   maximize passRate
 *   minimize elapsedS
 *   minimize totalTokens
 *   minimize steps
 * Dominance is checked within the same tasksKey (comparable benchmark subsets).
 */
export function computeParetoFrontier(runs) {
  const rows = runs.map((r) => (r.scores ? summarizeRunRow(r) : r))
  const frontier = []
  for (const a of rows) {
    let dominated = false
    for (const b of rows) {
      if (a.runId === b.runId) continue
      if (a.tasksKey && b.tasksKey && a.tasksKey !== b.tasksKey) continue
      const betterOrEqual =
        b.passRate >= a.passRate &&
        b.elapsedS <= a.elapsedS &&
        b.totalTokens <= a.totalTokens &&
        b.steps <= a.steps
      const strictlyBetter =
        b.passRate > a.passRate ||
        b.elapsedS < a.elapsedS ||
        b.totalTokens < a.totalTokens ||
        b.steps < a.steps
      if (betterOrEqual && strictlyBetter) {
        dominated = true
        break
      }
    }
    if (!dominated) frontier.push(a)
  }
  return sortRunRows(frontier)
}

export function sortRunRows(rows) {
  return [...rows].sort((a, b) => {
    if (b.passRate !== a.passRate) return b.passRate - a.passRate
    if (a.elapsedS !== b.elapsedS) return a.elapsedS - b.elapsedS
    if ((a.totalToolErrors ?? 0) !== (b.totalToolErrors ?? 0)) return (a.totalToolErrors ?? 0) - (b.totalToolErrors ?? 0)
    if (a.steps !== b.steps) return a.steps - b.steps
    return (a.totalTokens ?? 0) - (b.totalTokens ?? 0)
  })
}

export function selectBestRun(runs) {
  if (!runs || runs.length === 0) return null
  const rows = runs.map((r) => (r.scores ? summarizeRunRow(r) : r))
  return sortRunRows(rows)[0]
}

export function generateUnifiedDiff(fileA, fileB, labelA, labelB) {
  if (!existsSync(fileA) || !existsSync(fileB)) return ''
  try {
    execFileSync('diff', ['-u', '--label', labelA, '--label', labelB, fileA, fileB], {
      encoding: 'utf8',
    })
    return ''
  } catch (err) {
    if (err.status === 1 && err.stdout) return String(err.stdout)
    return ''
  }
}

export function writeRunArtifact({
  runsDir,
  runId,
  parentId,
  parentHarnessDir,
  candidateDir,
  label,
  split,
  proposer,
  modelInfo,
  audit,
  unitTests,
  hypothesis,
  scores,
  tracesSrcDir,
}) {
  const runDir = join(runsDir, runId)
  const harnessDir = join(runDir, 'harness')
  const tracesDir = join(runDir, 'traces')
  mkdirSync(harnessDir, { recursive: true })
  mkdirSync(tracesDir, { recursive: true })

  cpSync(join(candidateDir, 'index.js'), join(harnessDir, 'index.js'))
  if (existsSync(join(candidateDir, 'preset.yml'))) {
    cpSync(join(candidateDir, 'preset.yml'), join(harnessDir, 'preset.yml'))
  }

  let diffText = ''
  if (parentHarnessDir && existsSync(join(parentHarnessDir, 'index.js'))) {
    diffText += generateUnifiedDiff(
      join(parentHarnessDir, 'index.js'),
      join(harnessDir, 'index.js'),
      `${parentId}/index.js`,
      `${runId}/index.js`,
    )
    if (existsSync(join(parentHarnessDir, 'preset.yml')) && existsSync(join(harnessDir, 'preset.yml'))) {
      diffText += generateUnifiedDiff(
        join(parentHarnessDir, 'preset.yml'),
        join(harnessDir, 'preset.yml'),
        `${parentId}/preset.yml`,
        `${runId}/preset.yml`,
      )
    }
  }
  if (diffText) writeFileSync(join(harnessDir, 'patch.diff'), diffText, 'utf8')

  if (tracesSrcDir && existsSync(tracesSrcDir)) {
    for (const f of readdirSync(tracesSrcDir)) {
      cpSync(join(tracesSrcDir, f), join(tracesDir, f))
    }
  }

  const manifest = {
    runId,
    parentId: parentId || null,
    label,
    split,
    proposer: proposer || 'manual',
    createdAt: new Date().toISOString(),
    modelInfo: modelInfo || null,
    hashes: {
      indexJs: sha256File(join(harnessDir, 'index.js')),
      presetYml: sha256File(join(harnessDir, 'preset.yml')),
    },
    unitTests: unitTests || { ok: true },
    audit: audit || { ok: true },
  }

  writeFileSync(join(runDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  writeFileSync(join(runDir, 'scores.json'), JSON.stringify(scores, null, 2) + '\n', 'utf8')
  writeFileSync(join(runDir, 'hypothesis.md'), (hypothesis || '# Hypothesis\n\n(no hypothesis provided)\n').trim() + '\n', 'utf8')

  return runDir
}

export function refreshFrontierFile(storeRoot) {
  const runsDir = join(storeRoot, 'runs')
  const runs = listRuns(runsDir).filter((r) => r.manifest.split === 'train')
  const allRows = sortRunRows(runs.map(summarizeRunRow))
  const frontier = computeParetoFrontier(allRows)
  const payload = {
    updatedAt: new Date().toISOString(),
    totalRuns: allRows.length,
    bestRunId: allRows[0]?.runId || null,
    frontier,
    ranked: allRows,
  }
  writeFileSync(join(storeRoot, 'frontier.json'), JSON.stringify(payload, null, 2) + '\n', 'utf8')
  return payload
}

export function diffRuns(runsDir, runIdA, runIdB) {
  const a = loadRun(runsDir, runIdA)
  const b = loadRun(runsDir, runIdB)
  if (!a) throw new Error(`Run not found: ${runIdA}`)
  if (!b) throw new Error(`Run not found: ${runIdB}`)

  const codeDiffIndex = generateUnifiedDiff(
    join(a.dir, 'harness', 'index.js'),
    join(b.dir, 'harness', 'index.js'),
    `${runIdA}/index.js`,
    `${runIdB}/index.js`,
  )
  const codeDiffPreset = generateUnifiedDiff(
    join(a.dir, 'harness', 'preset.yml'),
    join(b.dir, 'harness', 'preset.yml'),
    `${runIdA}/preset.yml`,
    `${runIdB}/preset.yml`,
  )

  const mapA = new Map((a.scores.results || []).map((r) => [r.id, r]))
  const mapB = new Map((b.scores.results || []).map((r) => [r.id, r]))
  const taskIds = Array.from(new Set([...mapA.keys(), ...mapB.keys()])).sort()

  const taskDeltas = taskIds.map((id) => {
    const ra = mapA.get(id)
    const rb = mapB.get(id)
    const dPass = (rb?.passed ?? 0) - (ra?.passed ?? 0)
    const dTime = Number(((rb?.elapsedS ?? 0) - (ra?.elapsedS ?? 0)).toFixed(1))
    const dSteps = (rb?.steps ?? 0) - (ra?.steps ?? 0)
    const dEditErr = (rb?.editErrs ?? 0) - (ra?.editErrs ?? 0)
    const status = dPass > 0 ? 'IMPROVED' : dPass < 0 ? 'REGRESSED' : dTime < -5 ? 'FASTER' : dTime > 5 ? 'SLOWER' : 'SAME'
    return {
      id,
      name: rb?.name || ra?.name || id,
      status,
      a: ra ? `${ra.passed}/${ra.total} (${ra.elapsedS}s, ${ra.steps}st)` : 'n/a',
      b: rb ? `${rb.passed}/${rb.total} (${rb.elapsedS}s, ${rb.steps}st)` : 'n/a',
      dPass,
      dTime,
      dSteps,
      dEditErr,
    }
  })

  return {
    runA: summarizeRunRow(a),
    runB: summarizeRunRow(b),
    taskDeltas,
    codeDiff: [codeDiffIndex, codeDiffPreset].filter(Boolean).join('\n'),
  }
}
