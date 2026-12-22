import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const name = 'verify-hook-27b'

const CHECK_TIMEOUT_MS = 5000
const MAX_ERROR_LINES = 12
const MAX_ERROR_CHARS = 1000
const MAX_STEP_TEXT_CHARS = 12000

function traceHookNotice(tag, detail = '') {
  if (process.env.DSH_HOOK_TRACE !== '1') return
  try {
    process.stderr.write(JSON.stringify({ type: 'hook_notice', tag, detail: String(detail).slice(0, 180) }) + '\n')
  } catch {}
}
const MAX_BOOTSTRAP_ENTRIES = 40
const MAX_BOOTSTRAP_CHARS = 1600
const LARGE_FILE_BYTES = 16 * 1024

const BOOTSTRAP_IGNORE_DIRS = new Set([
  '.git',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  '.mypy_cache',
  '.pytest_cache',
  '.ruff_cache',
  'dist',
  'build',
  'target',
  '.next',
  '.cache',
])

let cachedToolsSummary = null

function probeAvailableTools() {
  if (cachedToolsSummary !== null) return cachedToolsSummary
  const probes = [
    ['python3', ['--version']],
    ['node', ['-v']],
    ['git', ['--version']],
    ['ruff', ['--version']],
    ['pytest', ['--version']],
    ['rg', ['--version']],
  ]
  const found = []
  for (const [cmd, args] of probes) {
    try {
      const out = execFileSync(cmd, args, {
        encoding: 'utf8',
        timeout: 800,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const firstLine = String(out || '').split(/\r?\n/, 1)[0].trim()
      const verMatch = firstLine.match(/v?\d+\.\d+(?:\.\d+)?/)
      found.push(verMatch ? `${cmd} ${verMatch[0]}` : cmd)
    } catch {
      // tool unavailable
    }
  }
  cachedToolsSummary = found.join(', ')
  return cachedToolsSummary
}

/**
 * Meta-Harness-style Turn-1 environment snapshot.
 * Runs synchronously in <15ms, strictly bounded in entry count and chars,
 * and injected ONCE on turn 1 step 1 so the system prompt prefix and KV cache
 * remain completely untouched across all subsequent steps.
 */
function formatFileEntry(fullPath, name, largeFileBytes) {
  try {
    const st = statSync(fullPath)
    if (st.size >= largeFileBytes) {
      const kb = Math.max(1, Math.round(st.size / 1024))
      return `${name} (${kb} KB — large file: use head/grep or read offset/limit)`
    }
  } catch {
    // ignore stat errors
  }
  return name
}

export function buildEnvironmentBootstrap(
  cwd,
  {
    maxEntries = MAX_BOOTSTRAP_ENTRIES,
    maxChars = MAX_BOOTSTRAP_CHARS,
    largeFileBytes = LARGE_FILE_BYTES,
    includeTools = true,
  } = {},
) {
  if (!cwd || !existsSync(cwd)) return null
  try {
    if (!statSync(cwd).isDirectory()) return null
  } catch {
    return null
  }

  const lines = [
    '[env-bootstrap] Initial workspace snapshot (captured before step 1 — use this directly instead of redundant initial ls/which calls):',
    `cwd: ${cwd}`,
  ]

  if (includeTools) {
    const tools = probeAvailableTools()
    if (tools) lines.push(`tools: ${tools}`)
  }

  if (existsSync(join(cwd, '.git'))) {
    try {
      const gitOut = execFileSync('git', ['status', '-sb'], {
        cwd,
        encoding: 'utf8',
        timeout: 500,
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim()
      if (gitOut) {
        const gl = gitOut.split(/\r?\n/)
        const preview = gl.slice(0, 5).join(' | ')
        lines.push(`git: ${preview}${gl.length > 5 ? ` (+${gl.length - 5} more)` : ''}`)
      }
    } catch {
      // ignore git errors
    }
  }

  const treeLines = []
  let omitted = 0
  try {
    const top = readdirSync(cwd, { withFileTypes: true })
      .filter((d) => !BOOTSTRAP_IGNORE_DIRS.has(d.name))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))

    for (const entry of top) {
      if (treeLines.length >= maxEntries) {
        omitted += 1
        continue
      }
      if (entry.isDirectory()) {
        treeLines.push(`- ${entry.name}/`)
        try {
          const children = readdirSync(join(cwd, entry.name), { withFileTypes: true })
            .filter((c) => !BOOTSTRAP_IGNORE_DIRS.has(c.name))
            .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
          for (const child of children) {
            if (treeLines.length >= maxEntries) {
              omitted += 1
              continue
            }
            treeLines.push(
              `  - ${child.isDirectory() ? `${child.name}/` : formatFileEntry(join(cwd, entry.name, child.name), child.name, largeFileBytes)}`,
            )
          }
        } catch {
          // ignore unreadable subdir
        }
      } else {
        treeLines.push(`- ${formatFileEntry(join(cwd, entry.name), entry.name, largeFileBytes)}`)
      }
    }
  } catch {
    return null
  }

  if (treeLines.length === 0) {
    lines.push('files: (empty directory)')
  } else {
    lines.push('files:')
    lines.push(...treeLines)
    if (omitted > 0) lines.push(`... (+${omitted} more entries)`)
  }

  const text = lines.join('\n')
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text
}

const EDIT_TOOL_RE = /^(edit|write|str_replace_editor|apply_patch)$/
const EXPLORATION_TOOL_RE = /^(read|read_image|glob|grep)$/
const EXPLORATION_ONLY_EXES = new Set([
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'ls',
  'cat',
  'head',
  'tail',
  'sed',
  'awk',
  'find',
  'wc',
  'pwd',
  'stat',
  'file',
  'tree',
])

const DEFAULT_REPETITION_PATTERNS = [
  /the model kept repeating itself/i,
  /stopped:\s*repetition/i,
]

const EXIT_CODE_PATTERNS = [
  /\[exit code:\s*(-?\d+)\]/i,
  /\[Command finished with exit code\s*(-?\d+)\]/i,
  /\[shell exited:\s*code\s*(-?\d+)\]/i,
]
const SIGNAL_MARKER_RE = /\[(?:shell )?killed by signal:\s*([^\]]+)\]/i
const STOPPED_MARKER_RE = /\[stopped:\s*([^\]]+)\]/i

const MISSING_DEPENDENCY_PATTERNS = [
  /ModuleNotFoundError\b/i,
  /No module named\b/i,
  /ImportError\b/i,
  /Cannot find module\b/i,
  /ERR_MODULE_NOT_FOUND\b/i,
  /command not found\b/i,
  /No such module\b/i,
]

const MISSING_ARTIFACT_PATTERNS = [
  /FileNotFoundError\b/i,
  /\bENOENT\b/,
  /No such file or directory/i,
  /Cannot find path\b/i,
  /\bdoes not exist\b/i,
]

let createUserMessageFn = null

async function resolveCreateUserMessage() {
  try {
    const mod = await import('@deepseek-ai/dsh-llm')
    if (typeof mod.createUserMessage === 'function') return mod.createUserMessage
  } catch {
    // try sibling global install relative to current Node executable
  }
  const candidates = [
    join(
      dirname(process.execPath),
      '..',
      'lib',
      'node_modules',
      '@deepseek-ai',
      'dsh',
      'node_modules',
      '@deepseek-ai',
      'dsh-llm',
      'lib',
      'index.js',
    ),
    join(
      homedir(),
      '.local',
      'opt',
      'node24',
      'lib',
      'node_modules',
      '@deepseek-ai',
      'dsh',
      'node_modules',
      '@deepseek-ai',
      'dsh-llm',
      'lib',
      'index.js',
    ),
  ]
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue
    try {
      const mod = await import(pathToFileURL(candidate).href)
      if (typeof mod.createUserMessage === 'function') return mod.createUserMessage
    } catch {
      // ignore and fall back
    }
  }
  return null
}

createUserMessageFn = await resolveCreateUserMessage()

function makeNotice(text, summary) {
  const m = typeof text === 'string' ? text.match(/\[[a-z0-9 -]+\]/i) : null
  if (m) traceHookNotice(m[0], text.slice(0, 140))
  const input = {
    content: [{ type: 'text', text }],
    source: { kind: 'verify-hook-27b', form: 'notice', summary },
  }
  if (createUserMessageFn) {
    return createUserMessageFn(input)
  }
  return Object.freeze({ id: randomUUID(), role: 'user', ...input })
}

function truncateError(raw) {
  const cleaned = String(raw || '').trim()
  if (!cleaned) return ''
  const lines = cleaned.split(/\r?\n/).slice(0, MAX_ERROR_LINES).join('\n')
  return lines.length > MAX_ERROR_CHARS ? `${lines.slice(0, MAX_ERROR_CHARS)}…` : lines
}

function extractFilePath(args) {
  if (!args || typeof args !== 'object') return null
  for (const key of ['file_path', 'path', 'file']) {
    if (typeof args[key] === 'string' && args[key].trim()) return args[key].trim()
  }
  return null
}

function sortJsonValue(value) {
  if (Array.isArray(value)) return value.map(sortJsonValue)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const k of Object.keys(value).sort()) out[k] = sortJsonValue(value[k])
    return out
  }
  return value
}

function canonicalFailureKey(exec) {
  const toolName = String(exec?.name || '')
  try {
    return `${toolName}:${JSON.stringify(sortJsonValue(exec?.arguments ?? ''))}`
  } catch {
    return `${toolName}:${String(exec?.arguments ?? '')}`
  }
}

export function extractResultText(result) {
  if (!result || typeof result !== 'object') return ''
  const parts = []
  if (typeof result.content === 'string') {
    parts.push(result.content)
  } else if (Array.isArray(result.content)) {
    for (const block of result.content) {
      if (typeof block === 'string') parts.push(block)
      else if (block && typeof block === 'object' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  if (typeof result.error?.message === 'string' && result.error.message) {
    parts.push(result.error.message)
  }
  if (result.value && typeof result.value === 'object') {
    for (const field of ['stderr', 'stdout', 'output', 'text', 'error']) {
      if (typeof result.value[field] === 'string' && result.value[field]) {
        parts.push(result.value[field])
      }
    }
  }
  return parts.join('\n')
}

/**
 * Detect tool failures across both `result.isError` and shell non-zero exit
 * codes (DSH bash/persistent-bash tools report non-zero exits with `isError: false`).
 */
export function extractResultFailure(exec, result) {
  const text = extractResultText(result)
  let exitCode = typeof result?.value?.exitCode === 'number' ? result.value.exitCode : null
  if (exitCode === null) {
    for (const re of EXIT_CODE_PATTERNS) {
      const m = re.exec(text)
      if (m) {
        const n = Number(m[1])
        if (Number.isInteger(n)) {
          exitCode = n
          break
        }
      }
    }
  }
  const killedSignal =
    typeof result?.value?.signal === 'string' && result.value.signal
      ? result.value.signal
      : SIGNAL_MARKER_RE.exec(text)?.[1]?.trim() || null
  const stopped =
    typeof result?.value?.stopped === 'string' && result.value.stopped
      ? result.value.stopped
      : STOPPED_MARKER_RE.exec(text)?.[1]?.trim() || null

  const failed =
    Boolean(result?.isError) ||
    (exitCode !== null && exitCode !== 0) ||
    Boolean(killedSignal) ||
    Boolean(stopped)

  if (!failed) {
    return { failed: false, kind: null, exitCode: exitCode ?? 0, text }
  }

  let kind = 'tool_error'
  if (MISSING_DEPENDENCY_PATTERNS.some((re) => re.test(text))) {
    kind = 'missing_dependency'
  } else if (MISSING_ARTIFACT_PATTERNS.some((re) => re.test(text))) {
    kind = 'missing_artifact'
  }

  return {
    failed: true,
    kind,
    exitCode,
    killedSignal,
    stopped,
    toolName: String(exec?.name || ''),
    text,
  }
}

/**
 * Gateway-agnostic repetition detector for assistant text.
 * Catches: (a) gateway repetition-stop notices, (b) >=5 identical non-trivial lines,
 * or (c) inline repeated 30-120 char chunks appearing >=4 times consecutively.
 */
export function detectTextRepetition(text, patterns = DEFAULT_REPETITION_PATTERNS) {
  if (typeof text !== 'string' || !text) return false
  if (patterns.some((re) => re.test(text))) return true

  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length >= 20)
  if (lines.length >= 5) {
    const counts = new Map()
    for (const l of lines) {
      const n = (counts.get(l) || 0) + 1
      if (n >= 5) return true
      counts.set(l, n)
    }
  }

  const tail = text.slice(-1200)
  if (tail.length >= 160 && /(.{30,120})\1{3,}/s.test(tail)) {
    return true
  }
  return false
}

/**
 * When `edit` fails due to a mismatch, locate an existing replacement or matching old anchor
 * and return a compact numbered excerpt so the model can reassess the target in 1 turn.
 */
export function buildEditFailureHint(absPath, args) {
  if (!absPath || !existsSync(absPath)) return null
  try {
    if (!statSync(absPath).isFile()) return null
    const rawOld = args?.old_string ?? args?.oldText ?? args?.target ?? args?.old_str
    if (typeof rawOld !== 'string' || !rawOld.trim()) return null

    const anchors = rawOld
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length >= 6)
    const fileText = readFileSync(absPath, 'utf8')
    const fileLines = fileText.split(/\r?\n/)
    const rawNew = args?.new_string ?? args?.newText ?? args?.new_str
    const replacementOffset =
      typeof rawNew === 'string' && rawNew.trim() && !fileText.includes(rawOld)
        ? fileText.indexOf(rawNew)
        : -1
    let bestIdx = replacementOffset === -1 ? -1 : fileText.slice(0, replacementOffset).split(/\r?\n/).length - 1
    for (const anchor of anchors) {
      if (bestIdx !== -1) break
      const idx = fileLines.findIndex((fl) => fl.trim() === anchor || fl.includes(anchor))
      if (idx !== -1) {
        bestIdx = idx
        break
      }
    }
    if (bestIdx === -1) return null

    const start = Math.max(0, bestIdx - 6)
    const end = Math.min(fileLines.length, bestIdx + 16)
    const excerpt = fileLines
      .slice(start, end)
      .map((l, i) => `${start + i + 1}: ${l}`)
      .join('\n')
    const capped = excerpt.length > 1400 ? `${excerpt.slice(0, 1400)}…` : excerpt
    if (replacementOffset !== -1) {
      return `[edit-heal] Requested replacement text already appears in ${absPath} at line ${bestIdx + 1}, while the exact old text is absent. Verify this is the intended location before retrying; the failed edit was not applied. Actual lines ${start + 1}-${end}:\n${capped}`
    }
    return `[edit-heal] Edit target did not match ${absPath} exactly. Actual lines ${start + 1}-${end} around closest match:\n${capped}`
  } catch {
    return null
  }
}

export function isUndetachedBackgroundLaunch(command) {
  if (typeof command !== 'string' || !command.trim()) return false
  // Join shell backslash-newline continuations before matching line-scoped background launches
  const normalized = command.replace(/\\\r?\n/g, ' ')
  if (/\b(?:setsid|start-stop-daemon|systemctl|supervisord)\b/.test(normalized)) return false
  // Plain `nohup ... &` (blocks SIGHUP only; stays in shell process group and dies on SIGTERM at session exit)
  if (/(?:^|[;&\n])\s*nohup\b[^;\n]*&\s*(?:$|[;\n])/m.test(normalized)) return true
  // Redirected background runtime/server process `&` without setsid
  if (/(?:^|[;&\n])[^;\n]*\b(?:python3?|node|uvicorn|gunicorn|flask|ruby|php|go\s+run|java)\b[^;\n]*(?:>|2>&1)[^;\n]*&\s*(?:$|[;\n])/m.test(normalized)) {
    return true
  }
  return false
}

export function extractBashWritePaths(cmdStr) {
  if (typeof cmdStr !== 'string' || !cmdStr.trim()) return []
  const firstLine = cmdStr.split(/\r?\n/, 1)[0]
  const found = new Set()

  const extGroup = '(?:json|yaml|html|bash|mjs|cjs|yml|htm|py|js|sh)'
  const patterns = [
    new RegExp(`(?:^|[\\s;|&])cat\\b[^\\n;|&]*?>>?\\s*['"]?([A-Za-z0-9_./-]+\\.${extGroup})(?=['"\\s;|&]|$)`, 'g'),
    new RegExp(`(?:^|[\\s;|&])tee\\b(?:\\s+-a)?\\s+['"]?([A-Za-z0-9_./-]+\\.${extGroup})(?=['"\\s;|&]|$)`, 'g'),
  ]
  for (const re of patterns) {
    for (const m of firstLine.matchAll(re)) {
      const p = m[1]
      if (!p || p.startsWith('/dev/') || p.startsWith('/tmp/')) continue
      found.add(p)
    }
  }
  return [...found]
}

export function extractBashSignature(cmdStr) {
  if (typeof cmdStr !== 'string') return ''
  let s = cmdStr.split(/\r?\n/, 1)[0].trim()
  if (!s) return ''

  s = s.replace(/^(?:(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)+/, '')
  s = s.replace(/^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*&&\s*/, '')

  let exe = ''
  let rest = ''
  const quoted = s.match(/^["']([^"']+)["'](.*)$/)
  if (quoted) {
    exe = basename(quoted[1]).toLowerCase()
    rest = quoted[2].trim()
  } else {
    const bare = s.match(/^(\S+)(.*)$/)
    if (!bare) return ''
    exe = basename(bare[1]).toLowerCase()
    rest = bare[2].trim()
  }

  if (['python', 'python3', 'node', 'npm', 'pnpm', 'cargo', 'go', 'git', 'bash', 'sh'].includes(exe)) {
    const sub = rest.match(/^(?:-[a-zA-Z]+\s+)*([A-Za-z0-9_./-]+)/)
    if (sub && !sub[1].startsWith('-')) {
      return `${exe}:${basename(sub[1]).toLowerCase()}`
    }
  }
  return exe
}

function isLikelyBashWrite(cmdStr) {
  if (typeof cmdStr !== 'string') return false
  if (extractBashWritePaths(cmdStr).length > 0) return true
  return /(?:^|[\s;|&])(?:cat\s+.*>|tee\s|sed\s+-i|mv\s|cp\s|rm\s|mkdir\s|python3?\s+.*(?:write_text|open\([^)]*['"][wa]))/.test(
    cmdStr,
  )
}

const missingCmds = new Set()

async function execQuiet(cmd, args, cwd) {
  if (missingCmds.has(cmd)) {
    return { ok: true, skipped: true, output: '' }
  }
  try {
    await execFileAsync(cmd, args, {
      cwd,
      timeout: CHECK_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
    })
    return { ok: true, output: '' }
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      missingCmds.add(cmd)
      return { ok: true, skipped: true, output: '' }
    }
    const out = [err?.stderr, err?.stdout, err?.message].filter(Boolean).join('\n')
    return { ok: false, output: truncateError(out) }
  }
}

async function checkHtmlInlineScripts(absPath, cwd) {
  const html = readFileSync(absPath, 'utf8')
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi
  let idx = 0
  for (const m of html.matchAll(scriptRe)) {
    const attrs = m[1] || ''
    const body = (m[2] || '').trim()
    if (!body) continue
    if (/\bsrc\s*=/i.test(attrs)) continue
    const typeMatch = attrs.match(/\btype\s*=\s*['"]?([^'">\s]+)['"]?/i)
    if (typeMatch) {
      const t = typeMatch[1].toLowerCase()
      const isJs =
        t === 'text/javascript' ||
        t === 'application/javascript' ||
        t === 'module' ||
        t === 'text/ecmascript'
      if (!isJs) continue
    }
    idx += 1
    const isModule = /\btype\s*=\s*['"]?module['"]?/i.test(attrs)
    const tmpFile = join(tmpdir(), `dsh-html-check-${randomUUID()}.${isModule ? 'mjs' : 'cjs'}`)
    try {
      writeFileSync(tmpFile, body, 'utf8')
      const res = await execQuiet(process.execPath, ['--check', tmpFile], cwd)
      if (!res.ok) {
        return `Inline <script> #${idx} syntax error in ${absPath}:\n${res.output}`
      }
    } finally {
      try {
        unlinkSync(tmpFile)
      } catch {
        // ignore
      }
    }
  }
  return null
}

export async function runQuickCheck(absPath, options = {}) {
  if (!absPath || !existsSync(absPath)) return null
  try {
    if (!statSync(absPath).isFile()) return null
  } catch {
    return null
  }

  const ext = extname(absPath).toLowerCase()
  const cwd = dirname(absPath)

  if (ext === '.json') {
    try {
      JSON.parse(readFileSync(absPath, 'utf8'))
      return null
    } catch (err) {
      return `JSON parse error in ${absPath}:\n${truncateError(err?.message || String(err))}`
    }
  }

  if (ext === '.py') {
    const pyc = await execQuiet('python3', ['-m', 'py_compile', absPath], cwd)
    if (!pyc.ok) return `Python syntax error in ${absPath}:\n${pyc.output}`
    const ruff = await execQuiet('ruff', ['check', '--select', 'E,F', '--no-fix', '--quiet', absPath], cwd)
    if (!ruff.ok && ruff.output) return `Ruff lint issue in ${absPath}:\n${ruff.output}`
    return null
  }

  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    const res = await execQuiet(process.execPath, ['--check', absPath], cwd)
    if (!res.ok) return `JavaScript syntax error in ${absPath}:\n${res.output}`
    return null
  }

  if (ext === '.sh' || ext === '.bash') {
    const res = await execQuiet('bash', ['-n', absPath], cwd)
    if (!res.ok) return `Shell syntax error in ${absPath}:\n${res.output}`
    return null
  }

  if (ext === '.yml' || ext === '.yaml') {
    const res = await execQuiet(
      'python3',
      [
        '-c',
        'import sys\ntry:\n import yaml\nexcept ImportError:\n sys.exit(0)\nyaml.safe_load(open(sys.argv[1], encoding="utf-8"))',
        absPath,
      ],
      cwd,
    )
    if (!res.ok) return `YAML parse error in ${absPath}:\n${res.output}`
    return null
  }

  if ((ext === '.html' || ext === '.htm') && options.checkHtmlScripts !== false) {
    return checkHtmlInlineScripts(absPath, cwd)
  }

  return null
}

function makeAgentState() {
  return {
    turn: -1,
    envBootstrapped: false,
    turnStartMs: 0,
    paceMidEmitted: false,
    paceLateEmitted: false,
    stepCount: 0,
    editCount: 0,
    preStopVerifyEmitted: false,
    daemonDetachHinted: false,
    failingInlineEditCount: 0,
    emptyRecoveries: 0,
    truncationRecoveries: 0,
    repeatRecoveries: 0,
    consecutiveRepeats: 0,
    unmodifiedBashSig: null,
    unmodifiedBashCount: 0,
    loopHintEmitted: false,
    // v2.2 zero-noise Self-Harness state
    failedKeys: new Map(), // canonicalFailureKey -> count since last edit
    sawActionableError: false,
    postErrorExploreCount: 0,
    postErrorStallEmitted: false,
    missingArtifactHinted: false,
    missingDepHinted: false,
    // per-step stream state
    stepHasText: false,
    stepHasThinking: false,
    stepHasToolCall: false,
    stepTruncated: false,
    stepRepeated: false,
    stepTextBuf: '',
  }
}

export function apply(ctx, rawConfig = {}) {
  const cfg = {
    maxTruncationRecoveries: rawConfig.maxTruncationRecoveries ?? 3,
    maxEmptyRecoveries: rawConfig.maxEmptyRecoveries ?? 2,
    maxRepeatRecoveries: rawConfig.maxRepeatRecoveries ?? 3,
    maxConsecutiveRepeats: rawConfig.maxConsecutiveRepeats ?? 2,
    unmodifiedBashLoopThreshold: rawConfig.unmodifiedBashLoopThreshold ?? 5,
    postErrorExploreThreshold: rawConfig.postErrorExploreThreshold ?? 4,
    checkBashWrites: rawConfig.checkBashWrites !== false,
    checkHtmlScripts: rawConfig.checkHtmlScripts !== false,
    enableEditHeal: rawConfig.enableEditHeal !== false,
    enableMissingArtifactGuard: rawConfig.enableMissingArtifactGuard !== false,
    enableMissingDepGuard: rawConfig.enableMissingDepGuard !== false,
    enableFailureAdapt: rawConfig.enableFailureAdapt !== false,
    enableHangTimeoutGuard: rawConfig.enableHangTimeoutGuard !== false,
    enableEnvBootstrap: rawConfig.enableEnvBootstrap !== false,
    enablePaceGuard: rawConfig.enablePaceGuard !== false,
    paceMidStep: rawConfig.paceMidStep ?? 14,
    paceLateStep: rawConfig.paceLateStep ?? 22,
    enablePreStopVerify: rawConfig.enablePreStopVerify !== false,
    enableDaemonDetachGuard: rawConfig.enableDaemonDetachGuard !== false,
    preStopMinSteps: rawConfig.preStopMinSteps ?? 15,
    preStopMinEdits: rawConfig.preStopMinEdits ?? 3,
    bootstrapMaxEntries: rawConfig.bootstrapMaxEntries ?? MAX_BOOTSTRAP_ENTRIES,
    bootstrapMaxChars: rawConfig.bootstrapMaxChars ?? MAX_BOOTSTRAP_CHARS,
    bootstrapLargeFileBytes: rawConfig.bootstrapLargeFileBytes ?? LARGE_FILE_BYTES,
    repetitionPatterns: Array.isArray(rawConfig.repetitionPatterns)
      ? rawConfig.repetitionPatterns.map((p) => (p instanceof RegExp ? p : new RegExp(String(p), 'i')))
      : DEFAULT_REPETITION_PATTERNS,
  }

  const states = new WeakMap()

  function getState(agent) {
    let st = states.get(agent)
    if (!st) {
      st = makeAgentState()
      states.set(agent, st)
    }
    return st
  }

  function resetErrorCycle(st) {
    st.failedKeys.clear()
    st.sawActionableError = false
    st.postErrorExploreCount = 0
    st.postErrorStallEmitted = false
    st.missingArtifactHinted = false
    st.missingDepHinted = false
    st.failingInlineEditCount = 0
  }

  function resetTurn(st, turn) {
    if (st.turn !== turn) {
      st.turn = turn
      st.turnStartMs = Date.now()
      st.paceMidEmitted = false
      st.paceLateEmitted = false
      st.stepCount = 0
      st.editCount = 0
      st.preStopVerifyEmitted = false
      st.daemonDetachHinted = false
      st.emptyRecoveries = 0
      st.truncationRecoveries = 0
      st.repeatRecoveries = 0
      st.consecutiveRepeats = 0
      st.unmodifiedBashSig = null
      st.unmodifiedBashCount = 0
      st.loopHintEmitted = false
      resetErrorCycle(st)
    }
  }

  function resetUnmodifiedBashLoop(st) {
    st.unmodifiedBashSig = null
    st.unmodifiedBashCount = 0
    st.loopHintEmitted = false
  }

  function recordErrorAndBuildNotices(st, exec, failure) {
    const notices = []
    st.sawActionableError = true
    st.postErrorExploreCount = 0
    st.postErrorStallEmitted = false

    const key = canonicalFailureKey(exec)
    const priorFails = st.failedKeys.get(key) || 0
    st.failedKeys.set(key, priorFails + 1)

    if (
      cfg.enableHangTimeoutGuard &&
      (failure.exitCode === 124 || Boolean(failure.killedSignal) || Boolean(failure.stopped))
    ) {
      notices.push(
        makeNotice(
          '[hang-timeout] The command timed out or was terminated while running. Check for blocking waits, deadlocks, or frozen-clock sleeps before re-running, and wrap the next run with a short timeout (e.g. `timeout 20s ...`).',
          'command timeout guard',
        ),
      )
      return notices
    }

    if (cfg.enableFailureAdapt && priorFails >= 1) {
      notices.push(
        makeNotice(
          `[failure-adapt] The exact \`${exec.name}\` call failed again (${priorFails + 1}x) with no file edits in between. Do not retry the same command with identical parameters—inspect the error and change the code, parameters, target, or strategy first.`,
          'repeat failure adaptation',
        ),
      )
      return notices
    }

    if (cfg.enableMissingDepGuard && failure.kind === 'missing_dependency' && !st.missingDepHinted) {
      st.missingDepHinted = true
      notices.push(
        makeNotice(
          '[missing-dep] A command failed due to a missing module or tool. Verify the interpreter/PYTHONPATH or create/install the missing dependency immediately—do not keep running code that depends on it.',
          'missing dependency guard',
        ),
      )
      return notices
    }

    if (cfg.enableMissingArtifactGuard && failure.kind === 'missing_artifact' && !st.missingArtifactHinted) {
      st.missingArtifactHinted = true
      notices.push(
        makeNotice(
          '[missing-artifact] A tool call failed due to a missing file or directory. Do not wander through unrelated files—locate the missing artifact and create or build it within 1-2 steps using write/edit or a build command.',
          'missing artifact guard',
        ),
      )
      return notices
    }

    return notices
  }

  function maybePostErrorExploreNotice(st) {
    if (!st.sawActionableError || cfg.postErrorExploreThreshold <= 0) return null
    st.postErrorExploreCount += 1
    if (st.postErrorExploreCount === cfg.postErrorExploreThreshold && !st.postErrorStallEmitted) {
      st.postErrorStallEmitted = true
      return makeNotice(
        `[post-error-stall] You performed ${st.postErrorExploreCount} consecutive read/search steps after an error without editing any file. Stop exploring—apply a concrete write/edit fix now, or conclude and report the blocker.`,
        'post-error exploration stall',
      )
    }
    return null
  }

  function resolveAgentCwd(agent) {
    try {
      if (agent && typeof agent.cwd === 'string' && agent.cwd) return agent.cwd
      if (agent?.workspace && typeof agent.workspace.cwd === 'string' && agent.workspace.cwd) {
        return agent.workspace.cwd
      }
      if (agent?.session && typeof agent.session.cwd === 'string' && agent.session.cwd) {
        return agent.session.cwd
      }
    } catch {
      // fallback below
    }
    return process.cwd()
  }

  function resolveAgentPath(agent, rawPath) {
    if (isAbsolute(rawPath)) return rawPath
    return resolve(resolveAgentCwd(agent), rawPath)
  }

  ctx.on('agent/pre-step', async ({ agent, messages, turn, step }, next) => {
    const st = getState(agent)
    const hasUserMsg = Array.isArray(messages) && messages.some((m) => m?.source?.kind === 'user')
    if (hasUserMsg) {
      resetTurn(st, turn)
    }
    if (Number.isFinite(step) && step > st.stepCount) {
      st.stepCount = step
    }

    const decision = await next()
    if (
      !agent ||
      !decision ||
      decision.kind === 'reject' ||
      !Array.isArray(decision.messages) ||
      decision.messages.length === 0
    ) {
      return decision
    }

    // Inject ONCE on a brand-new session's first user turn/step (never on resumed turns >= 2)
    if (cfg.enableEnvBootstrap && !st.envBootstrapped && turn === 1 && step === 1 && hasUserMsg) {
      st.envBootstrapped = true
      const alreadyPresent = decision.messages.some((m) =>
        Array.isArray(m?.content) && m.content.some((b) => typeof b?.text === 'string' && b.text.includes('[env-bootstrap]')),
      )
      if (!alreadyPresent) {
        const snapshot = buildEnvironmentBootstrap(resolveAgentCwd(agent), {
          maxEntries: cfg.bootstrapMaxEntries,
          maxChars: cfg.bootstrapMaxChars,
          largeFileBytes: cfg.bootstrapLargeFileBytes,
        })
        if (snapshot) {
          return {
            ...decision,
            messages: [...decision.messages, makeNotice(snapshot, 'environment bootstrap')],
          }
        }
      }
    }
    if (cfg.enablePaceGuard && agent && decision && decision.kind !== 'reject' && Array.isArray(decision.messages) && decision.messages.length > 0 && step > 1) {
      if (!st.turnStartMs) st.turnStartMs = Date.now()
      const elapsedS = (Date.now() - st.turnStartMs) / 1000
      const budgetS = Number(process.env.DSH_TURN_BUDGET_S || 0)
      const hitLate =
        !st.paceLateEmitted &&
        (budgetS > 0 ? elapsedS >= budgetS * 0.8 : step >= cfg.paceLateStep)
      const hitMid =
        !hitLate &&
        !st.paceMidEmitted &&
        (budgetS > 0 ? elapsedS >= budgetS * 0.55 : step >= cfg.paceMidStep)

      if (hitLate) {
        st.paceLateEmitted = true
        st.paceMidEmitted = true
        const msg = '[pace] Budget nearly exhausted (~' + Math.round(elapsedS) + 's, step ' + step + '). Stop exploratory loops, run the core end-to-end check now, and finalize your cleanest working fix.'
        return {
          ...decision,
          messages: [...decision.messages, makeNotice(msg, 'late budget pace guard')],
        }
      }
      if (hitMid) {
        st.paceMidEmitted = true
        const msg = '[pace] Elapsed ~' + Math.round(elapsedS) + 's (step ' + step + '). Prioritize running the end-to-end acceptance tests now to surface real remaining failures before doing further edits.'
        return {
          ...decision,
          messages: [...decision.messages, makeNotice(msg, 'mid budget pace guard')],
        }
      }
    }
    return decision
  })

  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (!agent || !frame) return
    const st = getState(agent)
    if (frame.type === 'start') {
      resetTurn(st, frame.turn)
      st.stepHasText = false
      st.stepHasThinking = false
      st.stepHasToolCall = false
      st.stepTruncated = false
      st.stepRepeated = false
      st.stepTextBuf = ''
      return
    }
    if (frame.type === 'chunk' && frame.chunk) {
      const ch = frame.chunk
      const ctype = String(ch.type || '')
      if (ctype.includes('text') && typeof (ch.text ?? ch.delta) === 'string') {
        const t = ch.text ?? ch.delta
        if (t.trim()) st.stepHasText = true
        st.stepTextBuf = (st.stepTextBuf + t).slice(-MAX_STEP_TEXT_CHARS)
        if (!st.stepRepeated && detectTextRepetition(st.stepTextBuf, cfg.repetitionPatterns)) {
          st.stepRepeated = true
        }
      } else if (ctype.includes('think') || ctype.includes('reason')) {
        st.stepHasThinking = true
      } else if (ctype.includes('tool')) {
        st.stepHasToolCall = true
        st.consecutiveRepeats = 0
      }
      const reason = String(ch.finishReason || ch.stopReason || ch.reason || '')
      if (reason === 'length' || reason === 'max_tokens' || reason === 'max-tokens') {
        st.stepTruncated = true
      }
    }
  })

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const downstream = await next()
    if (!exec?.agent) return downstream
    const st = getState(exec.agent)

    if (!result?.isError) {
      st.consecutiveRepeats = 0
    }

    if (exec.name === 'job_kill' && cfg.enableHangTimeoutGuard) {
      st.sawActionableError = true
      st.postErrorExploreCount = 0
      st.postErrorStallEmitted = false
      const notice = makeNotice(
        '[hang-timeout] You cancelled a hung background job. Before re-running it, fix the blocking wait/deadlock (e.g. frozen clock or unreleased lock) and wrap the next test run with a short timeout (e.g. `timeout 20s ...`).',
        'hung job recovery',
      )
      return {
        ...downstream,
        additionalContexts: [notice, ...(downstream.additionalContexts ?? [])],
      }
    }

    if (exec.name === 'bash' || exec.name === 'persistent_bash') {
      const cmdStr = typeof exec.arguments?.command === 'string' ? exec.arguments.command : ''
      const notices = []
      const bashWritten = extractBashWritePaths(cmdStr)
      const failure = extractResultFailure(exec, result)

      if (bashWritten.length > 0 || isLikelyBashWrite(cmdStr)) {
        resetUnmodifiedBashLoop(st)
        if (!failure.failed) {
          st.editCount += 1
          resetErrorCycle(st)
          st.failingInlineEditCount = 0
        } else {
          notices.push(...recordErrorAndBuildNotices(st, exec, failure))
          if (/python3?\b.*(?:write_text|\.replace\(|open\()/s.test(cmdStr)) {
            st.failingInlineEditCount += 1
            if (st.failingInlineEditCount === 2) {
              notices.push(
                makeNotice(
                  '[failure-adapt] Repeated inline Python file-patching in bash failed. Read the exact file lines and use targeted edit/write tool calls instead, then verify on one minimal failing case.',
                  'inline bash edit failure adapt',
                ),
              )
            }
          }
        }
        if (cfg.checkBashWrites && !result?.isError && bashWritten.length > 0) {
          for (const relPath of bashWritten) {
            const absPath = resolveAgentPath(exec.agent, relPath)
            const checkErr = await runQuickCheck(absPath, { checkHtmlScripts: cfg.checkHtmlScripts })
            if (checkErr) {
              st.sawActionableError = true
              st.postErrorExploreCount = 0
              st.postErrorStallEmitted = false
              notices.push(makeNotice(`[auto-check] ${checkErr}`, 'syntax check failed'))
            }
          }
        }
      } else {
        const sig = extractBashSignature(cmdStr)
        const baseExe = sig.split(':', 1)[0]

        if (failure.failed) {
          notices.push(...recordErrorAndBuildNotices(st, exec, failure))
        } else if (EXPLORATION_ONLY_EXES.has(baseExe)) {
          const stall = maybePostErrorExploreNotice(st)
          if (stall) notices.push(stall)
        }

        if (cfg.unmodifiedBashLoopThreshold > 0 && sig && !EXPLORATION_ONLY_EXES.has(baseExe)) {
          if (sig === st.unmodifiedBashSig) {
            st.unmodifiedBashCount += 1
          } else {
            st.unmodifiedBashSig = sig
            st.unmodifiedBashCount = 1
            st.loopHintEmitted = false
          }
          if (st.unmodifiedBashCount >= cfg.unmodifiedBashLoopThreshold && !st.loopHintEmitted) {
            st.loopHintEmitted = true
            notices.push(
              makeNotice(
                `[loop-hint] You ran similar "${sig}" shell commands ${st.unmodifiedBashCount} times in a row without editing any file. Either modify the code, switch verification strategy, or conclude and report current findings.`,
                'unmodified bash loop hint',
              ),
            )
          }
        }
      }

      if (
        cfg.enableDaemonDetachGuard &&
        !st.daemonDetachHinted &&
        !failure.failed &&
        !result?.isError &&
        isUndetachedBackgroundLaunch(cmdStr)
      ) {
        st.daemonDetachHinted = true
        notices.push(
          makeNotice(
            '[daemon-detach] A background process launched with plain `nohup ... &` or `&` stays in this shell process group and will be terminated when the agent session exits. If this service must persist after the session finishes, restart it in a detached session (e.g. `setsid <cmd> </dev/null >/var/log/service.log 2>&1 &`) or via a proper daemon/service manager.',
            'undetached background daemon guard',
          ),
        )
      }

      if (notices.length === 0) return downstream
      return {
        ...downstream,
        additionalContexts: [...notices, ...(downstream.additionalContexts ?? [])],
      }
    }

    // Self-healing excerpt on `edit` mismatch failure
    if (result?.isError && exec.name === 'edit' && cfg.enableEditHeal) {
      st.sawActionableError = true
      st.postErrorExploreCount = 0
      st.postErrorStallEmitted = false
      const rawPath = extractFilePath(exec.arguments)
      if (rawPath) {
        const absPath = resolveAgentPath(exec.agent, rawPath)
        const healMsg = buildEditFailureHint(absPath, exec.arguments)
        if (healMsg) {
          return {
            ...downstream,
            additionalContexts: [makeNotice(healMsg, 'edit mismatch excerpt'), ...(downstream.additionalContexts ?? [])],
          }
        }
      }
      const failure = extractResultFailure(exec, result)
      const notices = recordErrorAndBuildNotices(st, exec, failure)
      if (notices.length === 0) return downstream
      return {
        ...downstream,
        additionalContexts: [...notices, ...(downstream.additionalContexts ?? [])],
      }
    }

    // Non-edit tool errors (e.g. read hitting ENOENT / FileNotFoundError)
    if (result?.isError) {
      const failure = extractResultFailure(exec, result)
      const notices = recordErrorAndBuildNotices(st, exec, failure)
      if (notices.length === 0) return downstream
      return {
        ...downstream,
        additionalContexts: [...notices, ...(downstream.additionalContexts ?? [])],
      }
    }

    // Clean read/search exploration: zero-noise on normal sessions, only warns if stalling after an error
    if (EXPLORATION_TOOL_RE.test(exec.name)) {
      const stall = maybePostErrorExploreNotice(st)
      if (!stall) return downstream
      return {
        ...downstream,
        additionalContexts: [stall, ...(downstream.additionalContexts ?? [])],
      }
    }

    if (!EDIT_TOOL_RE.test(exec.name)) return downstream

    const rawPath = extractFilePath(exec.arguments)
    st.editCount += 1
    resetUnmodifiedBashLoop(st)
    resetErrorCycle(st)
    if (!rawPath) return downstream

    const absPath = resolveAgentPath(exec.agent, rawPath)
    const notices = []
    const checkErr = await runQuickCheck(absPath, { checkHtmlScripts: cfg.checkHtmlScripts })
    if (checkErr) {
      st.sawActionableError = true
      st.postErrorExploreCount = 0
      st.postErrorStallEmitted = false
      notices.push(makeNotice(`[auto-check] ${checkErr}`, 'syntax check failed'))
    }
    if (cfg.enableDaemonDetachGuard && !st.daemonDetachHinted) {
      const writtenText = String(exec.arguments?.content ?? exec.arguments?.new_string ?? '')
      const isShellScript = /\.sh$/i.test(rawPath) || /^#!\s*\S*\b(?:ba|da|z)?sh\b/.test(writtenText)
      if (isShellScript && isUndetachedBackgroundLaunch(writtenText)) {
        st.daemonDetachHinted = true
        notices.push(
          makeNotice(
            '[daemon-detach] This shell script launches a background process with plain `nohup ... &` or `&`, which stays in the agent shell process group and will be terminated when the session exits. If the service must persist after this session ends, launch it in a detached session (e.g. `setsid <cmd> </dev/null >/var/log/service.log 2>&1 &`) or via a proper daemon/service manager.',
            'undetached background daemon in script',
          ),
        )
      }
    }

    if (notices.length === 0) return downstream
    return {
      ...downstream,
      additionalContexts: [...notices, ...(downstream.additionalContexts ?? [])],
    }
  })

  ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
    if (!agent || signal?.aborted || typeof agent.steer !== 'function') return
    const st = getState(agent)
    if (st.turn !== turn) return

    // Gate 3: repetition-guard & gateway-agnostic repetition recovery with consecutive escalation
    if (st.stepRepeated) {
      st.consecutiveRepeats += 1
      if (
        st.repeatRecoveries < cfg.maxRepeatRecoveries &&
        st.consecutiveRepeats <= cfg.maxConsecutiveRepeats
      ) {
        st.repeatRecoveries += 1
        const msg =
          st.consecutiveRepeats === 1
            ? '[recovery] Your previous response was stopped due to repetition. Rewrite that step cleanly and concisely without repeating lines or lists, calling tools directly.'
            : '[recovery] Your response repeated twice in a row. Stop repeating the same pattern or long attribute list—switch to a shorter approach, a CLI one-liner, or a small modular file (<200 lines).'
        agent.steer(makeNotice(msg, 'repetition recovery'))
      }
      return
    }

    // Gate 1: max-tokens truncation recovery
    if (st.stepTruncated && st.truncationRecoveries < cfg.maxTruncationRecoveries) {
      st.truncationRecoveries += 1
      const isThinkingBlowout = st.stepHasThinking && !st.stepHasToolCall && !st.stepHasText
      const msg = isThinkingBlowout
        ? '[recovery] Your thinking hit max_tokens before emitting a tool call. Stop extended planning—immediately write one small concrete modular file (<250 lines) or run one concrete tool call.'
        : '[recovery] Your previous response was truncated by max_tokens. Do not emit one giant file in a single call—continue in smaller modular files (<250 lines each) and verify incrementally.'
      agent.steer(makeNotice(msg, 'truncation recovery'))
      return
    }

    // Gate 2: thinking-only / empty-response recovery
    if (!st.stepHasText && !st.stepHasToolCall && st.stepHasThinking && st.emptyRecoveries < cfg.maxEmptyRecoveries) {
      st.emptyRecoveries += 1
      agent.steer(
        makeNotice(
          '[recovery] Your last step ended after thinking without calling a tool or producing a visible response. Execute the next concrete tool call or provide your final answer.',
          'thinking-only recovery',
        ),
      )
      return
    }

    // Gate 4: single-shot pre-stop edge-case / differential self-verification for non-trivial multi-edit work
    if (
      cfg.enablePreStopVerify &&
      !st.preStopVerifyEmitted &&
      st.stepHasText &&
      !st.stepHasToolCall &&
      st.stepCount >= cfg.preStopMinSteps &&
      st.editCount >= cfg.preStopMinEdits
    ) {
      const budgetS = Number(process.env.DSH_TURN_BUDGET_S || 0)
      const elapsedS = st.turnStartMs ? (Date.now() - st.turnStartMs) / 1000 : 0
      const nearBudget = st.paceLateEmitted || (budgetS > 0 && elapsedS >= budgetS * 0.8)
      if (!nearBudget) {
        st.preStopVerifyEmitted = true
        agent.steer(
          makeNotice(
            '[pre-stop-verify] Before finalizing this multi-step implementation, do not rely solely on a small provided sample test. Run a quick /tmp edge-case and differential stress test covering boundary conditions, illegal or forbidden state transitions, flag/bitmask combinations, and diverse randomized inputs exercising dozens of deep/non-trivial states rather than only trivial initial states (comparing against any installed reference library/oracle if available). Fix any discrepancies found, re-verify, and then conclude concisely.',
            'pre-stop edge-case verification',
          ),
        )
        return
      }
    }
  })
}
