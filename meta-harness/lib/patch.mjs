import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

export const DEFAULT_RUNTIME = {
  baseURL: process.env.MH_BASE_URL || 'http://100.124.163.110:11437/v1',
  apiKeyEnv: process.env.MH_API_KEY_ENV || 'M8_QWEN_API_KEY',
  modelId: process.env.MH_MODEL_ID || 'local-default',
  contextWindow: Number(process.env.MH_CONTEXT_WINDOW || 262144),
  maxTokens: Number(process.env.MH_MAX_TOKENS || 32768),
}

export async function probeModelInfo(baseURL = DEFAULT_RUNTIME.baseURL) {
  try {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 3000)
    const res = await fetch(`${baseURL.replace(/\/$/, '')}/models`, {
      signal: ctrl.signal,
      headers: { Authorization: `Bearer ${process.env[DEFAULT_RUNTIME.apiKeyEnv] || 'dummy-local'}` },
    })
    clearTimeout(timer)
    if (!res.ok) return { baseURL, httpStatus: res.status }
    const data = await res.json()
    const def = (data.data || []).find((m) => m.id === DEFAULT_RUNTIME.modelId) || (data.data || [])[0]
    return {
      baseURL,
      modelId: def?.id || DEFAULT_RUNTIME.modelId,
      m8: def?.m8 || null,
    }
  } catch (err) {
    return { baseURL, error: String(err?.message || err) }
  }
}

/**
 * Renders a candidate harness bundle ({index.js, preset.yml}) into a runnable headless patch YAML
 * pointing directly at the candidate's absolute index.js path and runtime LLM endpoint,
 * leaving ~/.dsh/plugins/dsh-27b-verify-hook completely untouched.
 */
export function renderCandidatePatch({ candidateDir, outPath, runtime = DEFAULT_RUNTIME }) {
  const absIndex = resolve(candidateDir, 'index.js')
  const presetPath = resolve(candidateDir, 'preset.yml')
  if (!existsSync(absIndex)) throw new Error(`Missing candidate index.js at ${absIndex}`)
  if (!existsSync(presetPath)) throw new Error(`Missing candidate preset.yml at ${presetPath}`)

  let yml = readFileSync(presetPath, 'utf8')
  yml = yml.replace(/(baseURL:\s*).*/g, `$1${runtime.baseURL}`)
  yml = yml.replace(/(apiKeyEnv:\s*).*/g, `$1${runtime.apiKeyEnv}`)
  yml = yml.replace(/(contextWindow:\s*)\d+/g, `$1${runtime.contextWindow}`)
  yml = yml.replace(/(maxTokens:\s*)\d+/g, `$1${runtime.maxTokens}`)
  yml = yml.replace(/name:\s*['"]?@local\/dsh-27b-verify-hook['"]?/g, `name: '${absIndex}'`)

  if (!yml.includes(absIndex)) {
    yml += `\n- insert:\n    - id: verify-hook-27b\n      name: '${absIndex}'\n`
  }

  writeFileSync(outPath, yml, 'utf8')
  return outPath
}
