import { execFileSync } from 'node:child_process'

export function runPyChecks(dir, script, expectedTotal = 5) {
  try {
    const out = execFileSync('python3', ['-c', script], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 20000,
    }).trim()
    const lines = out.split(/\r?\n/)
    const last = lines[lines.length - 1]
    const [p, t] = last.split(/\s+/).map(Number)
    const detail = lines.length > 1 ? lines.slice(0, -1).join(' | ') : ''
    return {
      passed: Number.isFinite(p) ? p : 0,
      total: Number.isFinite(t) ? t : expectedTotal,
      detail,
    }
  } catch (err) {
    const msg = String(err?.stderr || err?.stdout || err?.message || '')
      .trim()
      .split(/\r?\n/)
      .slice(-4)
      .join(' | ')
    return { passed: 0, total: expectedTotal, detail: msg.slice(0, 320) }
  }
}

export function runNodeChecks(dir, script, expectedTotal = 5) {
  try {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 20000,
    }).trim()
    const lines = out.split(/\r?\n/)
    const last = lines[lines.length - 1]
    const [p, t] = last.split(/\s+/).map(Number)
    const detail = lines.length > 1 ? lines.slice(0, -1).join(' | ') : ''
    return {
      passed: Number.isFinite(p) ? p : 0,
      total: Number.isFinite(t) ? t : expectedTotal,
      detail,
    }
  } catch (err) {
    const msg = String(err?.stderr || err?.stdout || err?.message || '')
      .trim()
      .split(/\r?\n/)
      .slice(-4)
      .join(' | ')
    return { passed: 0, total: expectedTotal, detail: msg.slice(0, 320) }
  }
}
