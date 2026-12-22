import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

function parseScoreOutput(out, expectedTotal) {
  const lines = String(out || '').trim().split(/\r?\n/)
  const last = lines[lines.length - 1] || ''
  const [p, t] = last.split(/\s+/).map(Number)
  const detail = lines.length > 1 ? lines.slice(0, -1).join(' | ') : ''
  return {
    passed: Number.isFinite(p) ? p : 0,
    total: Number.isFinite(t) ? t : expectedTotal,
    detail,
  }
}

function formatErr(err, expectedTotal) {
  const msg = String(err?.stderr || err?.stdout || err?.message || '')
    .trim()
    .split(/\r?\n/)
    .slice(-6)
    .join(' | ')
  return { passed: 0, total: expectedTotal, detail: msg.slice(0, 420) }
}

export function runPyChecks(dir, script, expectedTotal = 5) {
  try {
    const out = execFileSync('python3', ['-c', script], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 25000,
    })
    return parseScoreOutput(out, expectedTotal)
  } catch (err) {
    return formatErr(err, expectedTotal)
  }
}

export function runNodeChecks(dir, script, expectedTotal = 5) {
  try {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 25000,
    })
    return parseScoreOutput(out, expectedTotal)
  } catch (err) {
    return formatErr(err, expectedTotal)
  }
}

/**
 * Decoupled out-of-band C++17 ASan+UBSan grading harness.
 * Compiles candidate sources + hidden driver outside the candidate workspace.
 */
export function runCppAsanChecks(dir, { sources, includeDirs = ['include'], driverCode, expectedTotal = 10 }) {
  const graderDir = mkdtempSync(join(tmpdir(), 'mh-cpp-grade-'))
  try {
    const driverPath = join(graderDir, 'hidden_driver.cpp')
    const binPath = join(graderDir, 'hidden_runner')
    writeFileSync(driverPath, driverCode, 'utf8')
    const args = [
      '-std=c++17',
      '-O1',
      '-g',
      '-Wall',
      '-Wextra',
      '-Werror',
      '-fsanitize=address,undefined',
      ...includeDirs.map((d) => `-I${resolve(dir, d)}`),
      ...sources.map((s) => resolve(dir, s)),
      driverPath,
      '-o',
      binPath,
    ]
    execFileSync('g++', args, { cwd: graderDir, encoding: 'utf8', timeout: 30000 })
    const out = execFileSync(binPath, [], {
      cwd: graderDir,
      encoding: 'utf8',
      timeout: 25000,
      env: {
        ...process.env,
        ASAN_OPTIONS: 'detect_leaks=1:halt_on_error=1:abort_on_error=0',
        UBSAN_OPTIONS: 'print_stacktrace=1:halt_on_error=1',
      },
    })
    return parseScoreOutput(out, expectedTotal)
  } catch (err) {
    return formatErr(err, expectedTotal)
  } finally {
    rmSync(graderDir, { recursive: true, force: true })
  }
}
