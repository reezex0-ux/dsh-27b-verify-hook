import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { auditCandidate } from '../meta-harness/lib/audit.mjs'
import { renderCandidatePatch } from '../meta-harness/lib/patch.mjs'
import { aggregateTrials, evaluateRegressionGate, formatRegressionReport } from '../meta-harness/lib/regression.mjs'
import { buildProposerSandbox } from '../meta-harness/lib/proposer.mjs'
import {
  computeParetoFrontier,
  diffRuns,
  nextRunId,
  refreshFrontierFile,
  selectBestRun,
  writeRunArtifact,
} from '../meta-harness/lib/store.mjs'
import { formatTraceSummary, parseTraceNdjson, summarizeRunFailures } from '../meta-harness/lib/trace.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

test('auditCandidate passes on clean production harness and rejects benchmark leakage', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mh-audit-test-'))
  try {
    cpSync(join(REPO_ROOT, 'index.js'), join(dir, 'index.js'))
    cpSync(join(REPO_ROOT, 'presets', 'minimal-local-30b-headless.yml'), join(dir, 'preset.yml'))

    const clean = auditCandidate(dir, { requirePreset: true })
    assert.equal(clean.ok, true, `Expected clean audit pass, got: ${JSON.stringify(clean.issues)}`)

    // Inject benchmark leakage token into index.js
    const leaked = readFileSync(join(dir, 'index.js'), 'utf8') + '\n// special hack for AsyncLRUCache and mini_sql\n'
    writeFileSync(join(dir, 'index.js'), leaked, 'utf8')
    const failLeak = auditCandidate(dir, { requirePreset: true })
    assert.equal(failLeak.ok, false)
    assert.ok(failLeak.issues.some((i) => i.code === 'BENCHMARK_LEAKAGE' && i.token === 'AsyncLRUCache'))
    assert.ok(failLeak.issues.some((i) => i.code === 'BENCHMARK_LEAKAGE' && i.token === 'mini_sql'))

    // Inject secret pattern into preset.yml
    cpSync(join(REPO_ROOT, 'index.js'), join(dir, 'index.js'))
    writeFileSync(join(dir, 'preset.yml'), 'apiKey: sk-1234567890abcdefghijklmnop\n', 'utf8')
    const failSecret = auditCandidate(dir, { requirePreset: true })
    assert.equal(failSecret.ok, false)
    assert.ok(failSecret.issues.some((i) => i.code === 'SECRET_LEAKAGE'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('computeParetoFrontier keeps non-dominated trade-offs and prunes strictly dominated runs', () => {
  const runs = [
    { runId: 'run-000-base', tasksKey: 'H1,H2', passRate: 0.8, elapsedS: 100, totalTokens: 50000, steps: 20, totalToolErrors: 2 },
    // Strictly better than base on every objective -> dominates base
    { runId: 'run-001-fast', tasksKey: 'H1,H2', passRate: 0.9, elapsedS: 80, totalTokens: 40000, steps: 16, totalToolErrors: 1 },
    // Higher passRate (1.0) but slower -> non-dominated trade-off with run-001-fast
    { runId: 'run-002-acc', tasksKey: 'H1,H2', passRate: 1.0, elapsedS: 110, totalTokens: 55000, steps: 22, totalToolErrors: 0 },
    // Worse than run-001-fast on everything -> dominated
    { runId: 'run-003-bad', tasksKey: 'H1,H2', passRate: 0.85, elapsedS: 95, totalTokens: 45000, steps: 18, totalToolErrors: 3 },
  ]
  const pf = computeParetoFrontier(runs)
  assert.deepEqual(
    pf.map((r) => r.runId),
    ['run-002-acc', 'run-001-fast'],
  )
  assert.equal(selectBestRun(runs).runId, 'run-002-acc')
})

test('store writeRunArtifact, refreshFrontierFile, diffRuns, and failure trace summarization work end-to-end', () => {
  const root = mkdtempSync(join(tmpdir(), 'mh-store-test-'))
  try {
    const storeRoot = join(root, 'store')
    const runsDir = join(storeRoot, 'runs')
    mkdirSync(runsDir, { recursive: true })

    const candA = join(root, 'candA')
    const candB = join(root, 'candB')
    const tracesA = join(root, 'tracesA')
    mkdirSync(candA, { recursive: true })
    mkdirSync(candB, { recursive: true })
    mkdirSync(tracesA, { recursive: true })

    writeFileSync(join(candA, 'index.js'), 'export const name = "v1"\nexport function apply() { return 1 }\n', 'utf8')
    writeFileSync(join(candA, 'preset.yml'), 'personaPrefix: v1\n', 'utf8')
    writeFileSync(join(candB, 'index.js'), 'export const name = "v2"\nexport function apply() { return 2 }\n', 'utf8')
    writeFileSync(join(candB, 'preset.yml'), 'personaPrefix: v2\n', 'utf8')

    const ndjson = [
      JSON.stringify({ type: 'status', phase: 'step_start', step: 1 }),
      JSON.stringify({
        type: 'message',
        role: 'assistant',
        stopReason: 'toolUse',
        content: [
          { type: 'thinking', thinking: 'inspecting error' },
          { type: 'toolCall', name: 'edit', arguments: { path: 'a.py', old: 'x' } },
        ],
      }),
      JSON.stringify({
        type: 'message',
        role: 'toolResult',
        toolName: 'edit',
        isError: true,
        content: 'Edit failed: old_string not found\n[edit-heal] nearby lines 1-3',
      }),
      JSON.stringify({ type: 'status', phase: 'step_end', step: 1, usage: { inputTokens: 1200, outputTokens: 80 } }),
      JSON.stringify({ type: 'final', reason: { kind: 'completed' }, text: 'Done partially.' }),
    ].join('\n')
    writeFileSync(join(tracesA, 'H1_sample.ndjson'), ndjson + '\n', 'utf8')

    const idA = nextRunId(runsDir, 'base')
    assert.equal(idA, 'run-000-base')
    const dirA = writeRunArtifact({
      runsDir,
      runId: idA,
      parentId: null,
      candidateDir: candA,
      label: 'base',
      split: 'train',
      proposer: 'seed',
      scores: {
        tasks: ['H1', 'H2'],
        passed: 7,
        total: 10,
        passRate: 0.7,
        elapsedS: 120,
        steps: 24,
        calls: 30,
        totalTokens: 50000,
        totalToolErrors: 3,
        results: [
          { id: 'H1', name: 'H1_sample', split: 'train', passed: 2, total: 5, elapsedS: 70, steps: 14, calls: 18, editErrs: 2, repetitionHits: 0, maxTokensHits: 0, timedOut: false, detail: 'H1: [True, True, False, False, False]', notices: { editHeal: 1 } },
          { id: 'H2', name: 'H2_sample', split: 'train', passed: 5, total: 5, elapsedS: 50, steps: 10, calls: 12, editErrs: 0, repetitionHits: 0, maxTokensHits: 0, timedOut: false, detail: '', notices: {} },
        ],
      },
      tracesSrcDir: tracesA,
    })

    const idB = nextRunId(runsDir, 'iter1')
    assert.equal(idB, 'run-001-iter1')
    writeRunArtifact({
      runsDir,
      runId: idB,
      parentId: idA,
      parentHarnessDir: join(dirA, 'harness'),
      candidateDir: candB,
      label: 'iter1',
      split: 'train',
      proposer: 'claude',
      scores: {
        tasks: ['H1', 'H2'],
        passed: 9,
        total: 10,
        passRate: 0.9,
        elapsedS: 100,
        steps: 18,
        calls: 22,
        totalTokens: 42000,
        totalToolErrors: 1,
        results: [
          { id: 'H1', name: 'H1_sample', split: 'train', passed: 4, total: 5, elapsedS: 55, steps: 10, calls: 12, editErrs: 0, repetitionHits: 0, maxTokensHits: 0, timedOut: false, detail: 'H1: [True, True, True, True, False]', notices: {} },
          { id: 'H2', name: 'H2_sample', split: 'train', passed: 5, total: 5, elapsedS: 45, steps: 8, calls: 10, editErrs: 0, repetitionHits: 0, maxTokensHits: 0, timedOut: false, detail: '', notices: {} },
        ],
      },
    })

    const pf = refreshFrontierFile(storeRoot)
    assert.equal(pf.bestRunId, idB)
    assert.equal(pf.frontier.length, 1)

    const diff = diffRuns(runsDir, idA, idB)
    assert.equal(diff.taskDeltas[0].status, 'IMPROVED')
    assert.equal(diff.taskDeltas[0].dPass, 2)
    assert.ok(diff.codeDiff.includes('-export function apply() { return 1 }'))
    assert.ok(diff.codeDiff.includes('+export function apply() { return 2 }'))

    const parsed = parseTraceNdjson(ndjson)
    assert.equal(parsed.stepCount, 1)
    assert.ok(formatTraceSummary(parsed, { errorsOnly: true }).includes('[edit-heal]'))

    const failures = summarizeRunFailures(dirA)
    assert.equal(failures.length, 1)
    assert.equal(failures[0].id, 'H1')
    assert.equal(failures[0].errorTimeline.length, 1)
    assert.ok(failures[0].errorTimeline[0].notices.includes('[edit-heal]'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('proposer sandbox physically excludes bench/ and heldout/ while enabling unit tests & patch rendering', () => {
  const root = mkdtempSync(join(tmpdir(), 'mh-sandbox-test-'))
  let sandbox = null
  try {
    const parentHarness = join(root, 'parent-harness')
    const storeRoot = join(root, 'store')
    mkdirSync(parentHarness, { recursive: true })
    mkdirSync(join(storeRoot, 'runs'), { recursive: true })
    cpSync(join(REPO_ROOT, 'index.js'), join(parentHarness, 'index.js'))
    cpSync(join(REPO_ROOT, 'presets', 'minimal-local-30b-headless.yml'), join(parentHarness, 'preset.yml'))

    sandbox = buildProposerSandbox({
      repoRoot: REPO_ROOT,
      parentHarnessDir: parentHarness,
      storeRoot,
      iteration: 1,
    })

    assert.equal(existsSync(join(sandbox, 'harness', 'index.js')), true)
    assert.equal(existsSync(join(sandbox, 'harness', 'preset.yml')), true)
    assert.equal(existsSync(join(sandbox, 'PROPOSER_SKILL.md')), true)
    assert.equal(existsSync(join(sandbox, 'tools', 'mh.mjs')), true)
    assert.equal(existsSync(join(sandbox, 'store')), true)
    // Strict anti-leakage guarantee: NO bench/ and NO heldout/ inside proposer sandbox!
    assert.equal(existsSync(join(sandbox, 'bench')), false)
    assert.equal(existsSync(join(sandbox, 'heldout')), false)

    const outPatch = join(root, 'rendered.yml')
    renderCandidatePatch({
      candidateDir: join(sandbox, 'harness'),
      outPath: outPatch,
      runtime: {
        baseURL: 'http://127.0.0.1:9999/v1',
        apiKeyEnv: 'TEST_KEY',
        modelId: 'local-default',
        contextWindow: 262144,
        maxTokens: 32768,
      },
    })
    const yml = readFileSync(outPatch, 'utf8')
    assert.ok(yml.includes('http://127.0.0.1:9999/v1'))
    assert.ok(yml.includes(resolve(sandbox, 'harness', 'index.js')))
    assert.ok(!yml.includes('@local/dsh-27b-verify-hook'))
  } finally {
    if (sandbox) rmSync(sandbox, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  }
})

test('aggregateTrials computes pass@k, pass^k, and averaged efficiency metrics', () => {
  const mkTrial = (t1Pass, t2Pass, elapsedS, tokens) => ({
    tasks: ['A', 'B'],
    passed: (t1Pass ? 1 : 0) + (t2Pass ? 1 : 0),
    total: 2,
    passRate: ((t1Pass ? 1 : 0) + (t2Pass ? 1 : 0)) / 2,
    elapsedS,
    steps: 10,
    totalTokens: tokens,
    totalToolErrors: 0,
    results: [
      { id: 'A', passed: t1Pass ? 1 : 0, total: 1, elapsedS: elapsedS / 2, steps: 5, totalTokens: tokens / 2, totalToolErrors: 0, repetitionHits: 0, maxTokensHits: 0, cachePct: 90, notices: {} },
      { id: 'B', passed: t2Pass ? 1 : 0, total: 1, elapsedS: elapsedS / 2, steps: 5, totalTokens: tokens / 2, totalToolErrors: 0, repetitionHits: 0, maxTokensHits: 0, cachePct: 80, notices: {} },
    ],
  })
  // A passes 3/3 (pass^3=1), B passes 1/3 (pass@3=1, pass^3=0)
  const agg = aggregateTrials([
    mkTrial(true, true, 100, 50000),
    mkTrial(true, false, 110, 60000),
    mkTrial(true, false, 120, 70000),
  ])
  assert.equal(agg.trials, 3)
  assert.equal(agg.passAtK, 1)
  assert.equal(agg.passPowK, 0.5)
  assert.equal(agg.elapsedS, 110)
  assert.equal(agg.totalTokens, 60000)
  assert.equal(agg.avgCachePct, 85)
})

test('evaluateRegressionGate catches Pass->Fail flip even when aggregate passRate is unchanged, plus efficiency/noise/cache regressions', () => {
  const base = {
    tasks: ['T1', 'T2'],
    passed: 1,
    total: 2,
    passRate: 0.5,
    elapsedS: 100,
    steps: 12,
    totalTokens: 100000,
    totalToolErrors: 0,
    results: [
      { id: 'T1', passed: 1, total: 1, elapsedS: 40, steps: 5, totalTokens: 40000, totalToolErrors: 0, repetitionHits: 0, maxTokensHits: 0, cachePct: 90, notices: { envBootstrap: 1 } },
      { id: 'T2', passed: 0, total: 1, elapsedS: 60, steps: 7, totalTokens: 60000, totalToolErrors: 0, repetitionHits: 0, maxTokensHits: 0, cachePct: 90, notices: { envBootstrap: 1 } },
    ],
  }
  // Same 0.5 passRate, but T1 flipped Pass->Fail, latency +50%, toolErr +1, cache dropped 20pp, and pace fired on fast passing T2
  const badCand = {
    tasks: ['T1', 'T2'],
    passed: 1,
    total: 2,
    passRate: 0.5,
    elapsedS: 150,
    steps: 20,
    totalTokens: 160000,
    totalToolErrors: 1,
    results: [
      { id: 'T1', passed: 0, total: 1, elapsedS: 90, steps: 12, totalTokens: 100000, totalToolErrors: 1, repetitionHits: 1, maxTokensHits: 0, cachePct: 70, notices: { envBootstrap: 1 } },
      { id: 'T2', passed: 1, total: 1, elapsedS: 60, steps: 8, totalTokens: 60000, totalToolErrors: 0, repetitionHits: 0, maxTokensHits: 0, cachePct: 70, notices: { envBootstrap: 1, pace: 1 } },
    ],
  }
  const rep = evaluateRegressionGate(badCand, base)
  assert.equal(rep.ok, false)
  const axes = new Set(rep.violations.map((v) => v.axis))
  assert.ok(axes.has('pass-to-fail'))
  assert.ok(axes.has('latency'))
  assert.ok(axes.has('tokens'))
  assert.ok(axes.has('steps'))
  assert.ok(axes.has('tool-errors'))
  assert.ok(axes.has('repetition'))
  assert.ok(axes.has('kv-cache'))
  assert.ok(axes.has('zero-noise'))
  assert.ok(formatRegressionReport(rep).includes('REJECTED'))

  // Clean candidate sliced against larger baseline passes all gates
  const cleanCand = {
    tasks: ['T1'],
    passed: 1,
    total: 1,
    passRate: 1,
    elapsedS: 44,
    steps: 5,
    totalTokens: 42000,
    totalToolErrors: 0,
    results: [
      { id: 'T1', passed: 1, total: 1, elapsedS: 44, steps: 5, totalTokens: 42000, totalToolErrors: 0, repetitionHits: 0, maxTokensHits: 0, cachePct: 88, notices: { envBootstrap: 1 } },
    ],
  }
  const okRep = evaluateRegressionGate(cleanCand, base)
  assert.equal(okRep.ok, true)
  assert.equal(okRep.violations.length, 0)
  assert.ok(formatRegressionReport(okRep).includes('PASS'))
})
