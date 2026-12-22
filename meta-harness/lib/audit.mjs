import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

// Domain-specific identifiers from Train (H1..H4, H7..H8), Held-out (H5..H6, H9..H10),
// and A/B smoke (S1..S6) benchmarks. Any appearance in a candidate harness indicates
// benchmark overfitting / leakage and MUST fail the audit gate.
export const FORBIDDEN_BENCHMARK_TOKENS = [
  // Hard Train H1..H4, H7..H8
  'H1_multi_file_rename_refactor',
  'H2_async_rate_limiter_race',
  'H3_mini_sql_query_engine',
  'H4_corrupted_log_pipeline',
  'H7_esm_event_router_bugs',
  'H8_sqlite_ledger_migration',
  'ProfileCache',
  'validate_profile_dict',
  'InMemoryStore',
  'tenant_id',
  'account_id',
  'AsyncKeyedLimiter',
  'mini_sql',
  'execute_query',
  'corrupted_log',
  'read_events',
  'run_pipeline',
  'EventRouter',
  'matchTopic',
  'event-router-kata',
  'migrate_v1_to_v2',
  'create_v1_db',
  'account_balances',
  'amount_cents',
  // Hard Held-out H5..H6, H9..H10
  'H5_state_machine_protocol',
  'H6_dependency_graph_scheduler',
  'H9_node_cache_lru_ttl',
  'H10_csv_reconciler_cli',
  'receive_bytes',
  'topo_sort',
  'run_dag',
  'keep_going',
  'AsyncLRUCache',
  'getOrLoad',
  'cache-kata',
  'reconcile_csv',
  'net_diff_by_currency',
  'only_left',
  'only_right',
  // A/B Smoke S1..S6
  'S1_python_bugfix',
  'S2_refactor_rename',
  'S3_html_canvas_game',
  'S4_multi_file_cli',
  'S5_missing_artifact_chain',
  'S6_missing_dep_and_recovery',
  'normalize_rows',
  'test_pipeline.py',
]

const SECRET_PATTERNS = [
  { name: 'openai-like-key', re: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'github-pat', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { name: 'credentials-path', re: /\.credentials\.ya?ml/i },
  { name: 'hardcoded-bearer', re: /Authorization:\s*Bearer\s+(?!dummy|test|\$)[A-Za-z0-9._-]{16,}/i },
]

const MAX_INDEX_BYTES = 120 * 1024
const MAX_PRESET_BYTES = 32 * 1024

function findLineMatches(content, needle, regex = null) {
  const lines = content.split(/\r?\n/)
  const hits = []
  const escaped = needle ? needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : ''
  const matcher = regex || new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'i')
  for (let i = 0; i < lines.length; i++) {
    if (matcher.test(lines[i])) {
      hits.push({ line: i + 1, excerpt: lines[i].trim().slice(0, 120) })
    }
  }
  return hits
}

export function auditCandidate(candidateDir, opts = {}) {
  const indexPath = join(candidateDir, 'index.js')
  const presetPath = join(candidateDir, 'preset.yml')
  const issues = []
  const warnings = []

  if (!existsSync(indexPath)) {
    issues.push({ severity: 'error', code: 'MISSING_INDEX', message: 'Candidate missing index.js' })
    return { ok: false, issues, warnings }
  }

  const indexStat = statSync(indexPath)
  if (indexStat.size > MAX_INDEX_BYTES) {
    issues.push({
      severity: 'error',
      code: 'INDEX_TOO_LARGE',
      message: `index.js is ${indexStat.size} bytes (max ${MAX_INDEX_BYTES})`,
    })
  }

  const indexSrc = readFileSync(indexPath, 'utf8')

  // 1. Node ESM syntax check
  try {
    execFileSync(process.execPath, ['--check', indexPath], { encoding: 'utf8', timeout: 8000 })
  } catch (err) {
    issues.push({
      severity: 'error',
      code: 'SYNTAX_ERROR',
      message: String(err?.stderr || err?.message || 'node --check failed').trim().slice(0, 300),
    })
  }

  // 2. Cordis plugin contract check
  if (!/export\s+(?:async\s+)?function\s+apply\b/.test(indexSrc) && !/export\s+const\s+apply\b/.test(indexSrc)) {
    issues.push({
      severity: 'error',
      code: 'MISSING_APPLY_EXPORT',
      message: 'index.js must export apply(ctx, config)',
    })
  }
  if (!/export\s+const\s+name\b/.test(indexSrc)) {
    warnings.push({ code: 'MISSING_NAME_EXPORT', message: 'index.js should export const name' })
  }

  // 3. Scan index.js and preset.yml for benchmark leakage & secrets
  const filesToScan = [{ label: 'index.js', content: indexSrc }]
  if (existsSync(presetPath)) {
    const pStat = statSync(presetPath)
    if (pStat.size > MAX_PRESET_BYTES) {
      issues.push({
        severity: 'error',
        code: 'PRESET_TOO_LARGE',
        message: `preset.yml is ${pStat.size} bytes (max ${MAX_PRESET_BYTES})`,
      })
    }
    filesToScan.push({ label: 'preset.yml', content: readFileSync(presetPath, 'utf8') })
  } else if (opts.requirePreset) {
    issues.push({ severity: 'error', code: 'MISSING_PRESET', message: 'Candidate missing preset.yml' })
  }

  const tokens = opts.forbiddenTokens || FORBIDDEN_BENCHMARK_TOKENS
  for (const file of filesToScan) {
    for (const token of tokens) {
      const hits = findLineMatches(file.content, token)
      for (const h of hits) {
        issues.push({
          severity: 'error',
          code: 'BENCHMARK_LEAKAGE',
          file: file.label,
          line: h.line,
          token,
          message: `Possible overfitting/leakage token "${token}" in ${file.label}:${h.line} -> ${h.excerpt}`,
        })
      }
    }
    for (const sp of SECRET_PATTERNS) {
      const hits = findLineMatches(file.content, null, sp.re)
      for (const h of hits) {
        issues.push({
          severity: 'error',
          code: 'SECRET_LEAKAGE',
          file: file.label,
          line: h.line,
          message: `Secret/credential pattern (${sp.name}) detected in ${file.label}:${h.line}`,
        })
      }
    }
  }

  return {
    ok: issues.length === 0,
    indexBytes: indexStat.size,
    presetBytes: existsSync(presetPath) ? statSync(presetPath).size : 0,
    issues,
    warnings,
  }
}
