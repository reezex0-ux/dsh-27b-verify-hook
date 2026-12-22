#!/usr/bin/env node
/**
 * Official Terminal-Bench 2.0 (laude-institute/terminal-bench-2) Runner for DeepSeek Harness (dsh)
 * Runs official Docker containers with host Node24/dsh bind-mounted read-only,
 * keeps /tests strictly absent during agent execution, and grades via official tests/test.sh.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { renderCandidatePatch, DEFAULT_RUNTIME } from '../meta-harness/lib/patch.mjs'
import { TB2_REGRESSION_TASKS } from '../meta-harness/lib/regression.mjs'
import { analyzeLogText } from '../scripts/analyze-logs.mjs'

export const TB2_TRAIN_TASKS = [
  'db-wal-recovery',
  'cancel-async-tasks',
  'llm-inference-batching-scheduler',
  'schemelike-metacircular-eval',
  'circuit-fibsqrt',
  'regex-chess',
  'build-cython-ext',
  'git-leak-recovery',
]

export const TB2_HELDOUT_TASKS = [
  'sqlite-db-truncate',
  'configure-git-webserver',
  'write-compressor',
  'path-tracing',
  'constraints-scheduling',
  'break-filter-js-from-html',
]

function parseArgs(argv) {
  const opts = {
    candidate: '',
    tb2Root: process.env.TB2_ROOT || join(homedir(), 'workspaces', 'terminal-bench-2'),
    node24Dir: process.env.DSH_NODE24_DIR || join(homedir(), '.local', 'opt', 'node24'),
    label: 'tb2-run',
    split: 'tb2-train',
    tasks: [],
    timeout: 0, // 0 = read official [agent].timeout_sec from task.toml
    maxTimeout: 0, // 0 = no cap
    verifyTimeout: 0, // 0 = read official [verifier].timeout_sec from task.toml
    saveLogs: '',
    jsonOut: '',
    baseURL: DEFAULT_RUNTIME.baseURL,
    memory: '4g',
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--candidate') opts.candidate = argv[++i]
    else if (a === '--tb2-root') opts.tb2Root = argv[++i]
    else if (a === '--node24-dir') opts.node24Dir = argv[++i]
    else if (a === '--label') opts.label = argv[++i]
    else if (a === '--split') opts.split = argv[++i]
    else if (a === '--tasks') opts.tasks = argv[++i].split(',').map((s) => s.trim()).filter(Boolean)
    else if (a === '--timeout') opts.timeout = Number(argv[++i])
    else if (a === '--max-timeout') opts.maxTimeout = Number(argv[++i])
    else if (a === '--verify-timeout') opts.verifyTimeout = Number(argv[++i])
    else if (a === '--save-logs') opts.saveLogs = argv[++i]
    else if (a === '--json-out') opts.jsonOut = argv[++i]
    else if (a === '--base-url') opts.baseURL = argv[++i]
    else if (a === '--memory') opts.memory = argv[++i]
  }
  if (opts.tasks.length === 0) {
    if (opts.split === 'tb2-heldout') opts.tasks = [...TB2_HELDOUT_TASKS]
    else if (opts.split === 'tb2-regress') opts.tasks = [...TB2_REGRESSION_TASKS]
    else if (opts.split === 'tb2-all') opts.tasks = [...TB2_TRAIN_TASKS, ...TB2_HELDOUT_TASKS]
    else opts.tasks = [...TB2_TRAIN_TASKS]
  }
  return opts
}

export function readTaskToml(taskDir) {
  const tomlPath = join(taskDir, 'task.toml')
  const defaults = { agentTimeoutSec: 900, verifierTimeoutSec: 900, memoryMb: 2048 }
  if (!existsSync(tomlPath)) return defaults
  try {
    const raw = readFileSync(tomlPath, 'utf8')
    const secVal = (section, key) => {
      const m = raw.match(new RegExp(`\\[${section}\\][^\\[]*?${key}\\s*=\\s*([0-9.]+)`, 's'))
      return m ? Number(m[1]) : null
    }
    const agentT = secVal('agent', 'timeout_sec')
    const verifyT = secVal('verifier', 'timeout_sec')
    const memMb = secVal('environment', 'memory_mb')
    return {
      agentTimeoutSec: Number.isFinite(agentT) && agentT > 0 ? Math.ceil(agentT) : defaults.agentTimeoutSec,
      verifierTimeoutSec: Number.isFinite(verifyT) && verifyT > 0 ? Math.ceil(verifyT) : defaults.verifierTimeoutSec,
      memoryMb: Number.isFinite(memMb) && memMb > 0 ? Math.ceil(memMb) : defaults.memoryMb,
    }
  } catch {
    return defaults
  }
}

function ensureDockerImage(tb2Root, taskName) {
  const tag = `tb2-${taskName}`
  const check = spawnSync('docker', ['image', 'inspect', tag], { stdio: 'ignore' })
  if (check.status === 0) return tag
  const envDir = join(tb2Root, taskName, 'environment')
  console.log(`  [docker build] ${tag} from ${envDir} ...`)
  const b = spawnSync('docker', ['build', '-q', '-t', tag, envDir], {
    encoding: 'utf8',
    timeout: 600000,
  })
  if (b.status !== 0) {
    throw new Error(`docker build failed for ${taskName}: ${(b.stderr || b.stdout || '').slice(-400)}`)
  }
  return tag
}

function parseVerifierResult(verifierOutDir, verifyRun) {
  const rewardPath = join(verifierOutDir, 'reward.txt')
  const ctrfPath = join(verifierOutDir, 'ctrf.json')
  let reward = 0
  if (existsSync(rewardPath)) {
    const raw = readFileSync(rewardPath, 'utf8').trim()
    reward = Number(raw) >= 1 ? 1 : 0
  }
  let detail = ''
  let subPassed = null
  let subTotal = null
  if (existsSync(ctrfPath)) {
    try {
      const ctrf = JSON.parse(readFileSync(ctrfPath, 'utf8'))
      const sum = ctrf?.results?.summary
      if (sum) {
        subPassed = Number(sum.passed || 0)
        subTotal = Number(sum.tests || 0)
      }
      const failedTests = (ctrf?.results?.tests || [])
        .filter((t) => t.status !== 'passed')
        .map((t) => `${t.name}: ${String(t.message || '').replace(/\s+/g, ' ').slice(0, 140)}`)
      detail = `pytest ${subPassed ?? '?'}/${subTotal ?? '?'}` + (failedTests.length ? ` | FAIL: ${failedTests.slice(0, 4).join(' ; ')}` : '')
    } catch {
      detail = 'ctrf parse error'
    }
  }
  if (!detail && reward === 0) {
    const tail = `${verifyRun.stdout || ''}\n${verifyRun.stderr || ''}`.trim().split(/\r?\n/).slice(-6).join(' | ')
    detail = tail.slice(0, 360)
  }
  return {
    passed: reward,
    total: 1,
    subPassed,
    subTotal,
    detail,
  }
}

export function runTb2Benchmark(opts) {
  const workRoot = mkdtempSync(join(tmpdir(), `dsh-tb2-${opts.label.replace(/[^a-zA-Z0-9._-]/g, '_')}-`))
  if (opts.saveLogs) mkdirSync(opts.saveLogs, { recursive: true })

  // Stage candidate harness files & render container-internal patch.yml pointing at /opt/mh-cand/index.js
  const candMount = join(workRoot, 'cand')
  mkdirSync(candMount, { recursive: true })
  const candSrc = opts.candidate ? resolve(opts.candidate) : process.cwd()
  cpSync(join(candSrc, 'index.js'), join(candMount, 'index.js'))
  const presetSrc = existsSync(join(candSrc, 'preset.yml'))
    ? join(candSrc, 'preset.yml')
    : join(process.cwd(), 'presets', 'minimal-local-30b-headless.yml')
  cpSync(presetSrc, join(candMount, 'preset.yml'))

  const containerPatch = join(candMount, 'patch.yml')
  renderCandidatePatch({
    candidateDir: candMount,
    outPath: containerPatch,
    runtime: { ...DEFAULT_RUNTIME, baseURL: opts.baseURL },
  })
  // Rewrite host path to container mount path /opt/mh-cand/index.js
  let patchYml = readFileSync(containerPatch, 'utf8')
  patchYml = patchYml.split(resolve(candMount, 'index.js')).join('/opt/mh-cand/index.js')
  writeFileSync(containerPatch, patchYml, 'utf8')

  const results = []
  console.log(`=== Official Terminal-Bench 2.0 [${opts.label}] split=${opts.split} tasks=${opts.tasks.length} ===`)

  try {
    for (const taskName of opts.tasks) {
      const taskDir = join(opts.tb2Root, taskName)
      const instPath = join(taskDir, 'instruction.md')
      const testsDir = join(taskDir, 'tests')
      if (!existsSync(instPath)) {
        console.error(`Missing TB2 task: ${taskDir}`)
        continue
      }
      const splitLabel = TB2_HELDOUT_TASKS.includes(taskName) ? 'heldout' : 'train'
      const toml = readTaskToml(taskDir)
      const taskTimeout =
        opts.timeout > 0
          ? opts.timeout
          : opts.maxTimeout > 0
            ? Math.min(toml.agentTimeoutSec, opts.maxTimeout)
            : toml.agentTimeoutSec
      const taskVerifyTimeout = opts.verifyTimeout > 0 ? opts.verifyTimeout : toml.verifierTimeoutSec
      const tag = ensureDockerImage(opts.tb2Root, taskName)

      const taskRunTmp = join(workRoot, taskName)
      const verifierOutDir = join(taskRunTmp, 'verifier')
      mkdirSync(verifierOutDir, { recursive: true })
      const instFile = join(candMount, 'instruction.txt')
      writeFileSync(instFile, readFileSync(instPath, 'utf8'), 'utf8')

      let cid = ''
      const t0 = Date.now()
      try {
        cid = execFileSync(
          'docker',
          [
            'run',
            '-d',
            '--memory',
            opts.memory,
            '-v',
            `${opts.node24Dir}:/opt/dsh-node:ro`,
            '-v',
            `${candMount}:/opt/mh-cand:ro`,
            tag,
            'sleep',
            String(taskTimeout + taskVerifyTimeout + 120),
          ],
          { encoding: 'utf8' },
        ).trim()

        // 1. Run dsh inside the container (NO /tests present!)
        const agentRun = spawnSync(
          'docker',
          [
            'exec',
            '-e',
            'PATH=/opt/dsh-node/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
            '-e',
            'HOME=/tmp/dsh-home',
            '-e',
            'M8_QWEN_API_KEY=dummy-local',
            '-e',
            'DSH_HOOK_TRACE=1',
            '-e',
            `DSH_TURN_BUDGET_S=${taskTimeout}`,
            cid,
            'bash',
            '-c',
            'export PATH="/opt/dsh-node/bin:$PATH" && mkdir -p /tmp/dsh-home && /opt/dsh-node/bin/dsh --profile headless --patch /opt/mh-cand/patch.yml --permission-mode danger-full-access --json "$(cat /opt/mh-cand/instruction.txt)"',
          ],
          {
            encoding: 'utf8',
            timeout: taskTimeout * 1000,
            maxBuffer: 40 * 1024 * 1024,
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        )
        const elapsedS = Number(((Date.now() - t0) / 1000).toFixed(1))
        const stdout = agentRun.stdout || ''
        const stderr = agentRun.stderr || ''
        const timedOut =
          agentRun.error?.code === 'ETIMEDOUT' || agentRun.signal === 'SIGTERM' || agentRun.signal === 'SIGKILL'

        // Kill any stray dsh process inside container before grading
        spawnSync('docker', ['exec', cid, 'bash', '-lc', 'pkill -f "/opt/dsh-node/bin/dsh" 2>/dev/null || true'], {
          stdio: 'ignore',
          timeout: 10000,
        })

        // 2. Copy official /tests into container AFTER agent finishes and run official test.sh
        execFileSync('docker', ['cp', testsDir, `${cid}:/tests`], { stdio: 'ignore' })
        const verifyRun = spawnSync(
          'docker',
          ['exec', cid, 'bash', '-lc', 'mkdir -p /logs/verifier && bash /tests/test.sh'],
          {
            encoding: 'utf8',
            timeout: taskVerifyTimeout * 1000,
            maxBuffer: 15 * 1024 * 1024,
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        )
        spawnSync('docker', ['cp', `${cid}:/logs/verifier/.`, verifierOutDir], { stdio: 'ignore' })

        const score = parseVerifierResult(verifierOutDir, verifyRun)
        const stats = analyzeLogText(stderr ? `${stdout}\n${stderr}` : stdout, taskName)
        const editErrs = stats.toolErrors.edit || 0
        const totalToolErrors = Object.values(stats.toolErrors).reduce((a, b) => a + b, 0)
        const totalCalls = Object.values(stats.tools).reduce((a, b) => a + b, 0)
        const totalPrompt = (stats.inTokens || 0) + (stats.cacheTokens || 0)

        const entry = {
          id: taskName,
          split: splitLabel,
          name: taskName,
          timeoutSec: taskTimeout,
          verifyTimeoutSec: taskVerifyTimeout,
          elapsedS,
          passed: score.passed,
          total: score.total,
          passRate: score.passed,
          subPassed: score.subPassed,
          subTotal: score.subTotal,
          detail: score.detail,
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
          cachePct: totalPrompt > 0 ? Number((((stats.cacheTokens || 0) / totalPrompt) * 100).toFixed(1)) : 0,
          repetitionHits: stats.repetitionHits,
          maxTokensHits: stats.maxTokensHits,
          maxBashStreak: stats.maxUnmodifiedBashStreak || 0,
          notices: stats.notices,
          finalReason: stats.finalReason,
          exitCode: agentRun.status,
          timedOut,
        }
        results.push(entry)

        if (opts.saveLogs) {
          writeFileSync(join(opts.saveLogs, `${taskName}_${taskName}.ndjson`), stdout, 'utf8')
          if (stderr) writeFileSync(join(opts.saveLogs, `${taskName}_${taskName}.stderr`), stderr, 'utf8')
          writeFileSync(join(opts.saveLogs, `${taskName}_${taskName}.verify.json`), JSON.stringify(entry, null, 2) + '\n', 'utf8')
          const verifyOutText = `${verifyRun.stdout || ''}\n${verifyRun.stderr || ''}`.trim()
          if (verifyOutText) writeFileSync(join(opts.saveLogs, `${taskName}_${taskName}.verifier.log`), verifyOutText + '\n', 'utf8')
        }

        const n = stats.notices
        const subStr = score.subTotal != null ? ` (pytest ${score.subPassed}/${score.subTotal})` : ''
        console.log(
          `  [${splitLabel}] ${taskName}: ${score.passed}/${score.total}${subStr} | ${elapsedS}s/${taskTimeout}s | steps=${stats.steps} calls=${totalCalls} editErr=${editErrs} rep=${stats.repetitionHits} maxTok=${stats.maxTokensHits} to=${timedOut ? 1 : 0} | notices(boot=${n.envBootstrap},chk=${n.autoCheck},heal=${n.editHeal},loop=${n.loopHint},miss=${n.missingArtifact + n.missingDep},adapt=${n.failureAdapt},stall=${n.postErrorStall},pace=${n.pace || 0},psv=${n.preStopVerify || 0},rec=${n.recovery})`,
        )
        if (score.passed === 0 && score.detail) {
          console.log(`      FAIL_DETAIL: ${score.detail.slice(0, 260)}`)
        }
      } finally {
        if (cid) {
          spawnSync('docker', ['rm', '-f', cid], { stdio: 'ignore', timeout: 15000 })
        }
      }
    }

    const totPass = results.reduce((a, r) => a + r.passed, 0)
    const totMax = results.reduce((a, r) => a + r.total, 0)
    const totTime = Number(results.reduce((a, r) => a + r.elapsedS, 0).toFixed(1))
    const totSteps = results.reduce((a, r) => a + r.steps, 0)
    const totCalls = results.reduce((a, r) => a + r.calls, 0)
    const totTokens = results.reduce((a, r) => a + r.totalTokens, 0)
    const totToolErrors = results.reduce((a, r) => a + r.totalToolErrors, 0)

    const summary = {
      suite: 'terminal-bench-2',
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
      results,
    }
    console.log(
      `\nSUMMARY [${opts.label}] (TB2): ${totPass}/${totMax} (${(summary.passRate * 100).toFixed(1)}%) | total=${totTime}s | steps=${totSteps} | calls=${totCalls} | tokens=${totTokens}`,
    )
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
  runTb2Benchmark(parseArgs(process.argv.slice(2)))
}
