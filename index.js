import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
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

const EDIT_TOOL_RE = /^(edit|write|str_replace_editor|apply_patch)$/
const EXPLORATION_ONLY_EXES = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ls', 'cat', 'head', 'tail', 'sed', 'awk', 'find', 'wc', 'pwd', 'stat', 'file', 'tree'])

const DEFAULT_REPETITION_PATTERNS = [
  /the model kept repeating itself/i,
  /stopped:\s*repetition/i,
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
    join(dirname(process.execPath), '..', 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-llm', 'lib', 'index.js'),
    join(homedir(), '.local', 'opt', 'node24', 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-llm', 'lib', 'index.js'),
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
 * When `edit` fails due to a mismatch, locate the closest matching anchor line in the file
 * and return a compact ±12-line numbered excerpt so the model can fix the target in 1 turn.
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
    if (anchors.length === 0) return null

    const fileLines = readFileSync(absPath, 'utf8').split(/\r?\n/)
    let bestIdx = -1
    for (const anchor of anchors) {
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
    return `[edit-heal] Edit target did not match ${absPath} exactly. Actual lines ${start + 1}-${end} around closest match:\n${capped}`
  } catch {
    return null
  }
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

async function execQuiet(cmd, args, cwd) {
  try {
    await execFileAsync(cmd, args, {
      cwd,
      timeout: CHECK_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
    })
    return { ok: true, output: '' }
  } catch (err) {
    if (err && err.code === 'ENOENT') {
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
    emptyRecoveries: 0,
    truncationRecoveries: 0,
    repeatRecoveries: 0,
    consecutiveRepeats: 0,
    unmodifiedBashSig: null,
    unmodifiedBashCount: 0,
    loopHintEmitted: false,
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
    checkBashWrites: rawConfig.checkBashWrites !== false,
    checkHtmlScripts: rawConfig.checkHtmlScripts !== false,
    enableEditHeal: rawConfig.enableEditHeal !== false,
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

  function resetTurn(st, turn) {
    if (st.turn !== turn) {
      st.turn = turn
      st.emptyRecoveries = 0
      st.truncationRecoveries = 0
      st.repeatRecoveries = 0
      st.consecutiveRepeats = 0
      st.unmodifiedBashSig = null
      st.unmodifiedBashCount = 0
      st.loopHintEmitted = false
    }
  }

  function resetUnmodifiedBashLoop(st) {
    st.unmodifiedBashSig = null
    st.unmodifiedBashCount = 0
    st.loopHintEmitted = false
  }

  function resolveAgentPath(agent, rawPath) {
    if (isAbsolute(rawPath)) return rawPath
    let baseCwd = process.cwd()
    try {
      if (ctx.workingDirectory && typeof ctx.workingDirectory.get === 'function') {
        const wd = ctx.workingDirectory.get(agent)
        if (typeof wd === 'string' && wd) baseCwd = wd
      } else if (typeof agent?.cwd === 'string' && agent.cwd) {
        baseCwd = agent.cwd
      }
    } catch {
      // fallback to process.cwd()
    }
    return resolve(baseCwd, rawPath)
  }

  ctx.on('agent/pre-step', async ({ agent, messages, turn }, next) => {
    const st = getState(agent)
    if (Array.isArray(messages) && messages.some((m) => m?.source?.kind === 'user')) {
      resetTurn(st, turn)
    }
    return next()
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

    if (exec.name === 'bash' || exec.name === 'persistent_bash') {
      const cmdStr = typeof exec.arguments?.command === 'string' ? exec.arguments.command : ''
      const notices = []
      const bashWritten = extractBashWritePaths(cmdStr)

      if (bashWritten.length > 0 || isLikelyBashWrite(cmdStr)) {
        resetUnmodifiedBashLoop(st)
        if (cfg.checkBashWrites && !result?.isError && bashWritten.length > 0) {
          for (const relPath of bashWritten) {
            const absPath = resolveAgentPath(exec.agent, relPath)
            const checkErr = await runQuickCheck(absPath, { checkHtmlScripts: cfg.checkHtmlScripts })
            if (checkErr) {
              notices.push(makeNotice(`[auto-check] ${checkErr}`, 'syntax check failed'))
            }
          }
        }
      } else if (cfg.unmodifiedBashLoopThreshold > 0) {
        const sig = extractBashSignature(cmdStr)
        const baseExe = sig.split(':', 1)[0]
        if (sig && !EXPLORATION_ONLY_EXES.has(baseExe)) {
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

      if (notices.length === 0) return downstream
      return {
        ...downstream,
        additionalContexts: [...notices, ...(downstream.additionalContexts ?? [])],
      }
    }

    // Self-healing excerpt on `edit` mismatch failure
    if (result?.isError && exec.name === 'edit' && cfg.enableEditHeal) {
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
      return downstream
    }

    if (result?.isError || !EDIT_TOOL_RE.test(exec.name)) return downstream

    const rawPath = extractFilePath(exec.arguments)
    if (!rawPath) return downstream

    const absPath = resolveAgentPath(exec.agent, rawPath)
    resetUnmodifiedBashLoop(st)

    const notices = []
    const checkErr = await runQuickCheck(absPath, { checkHtmlScripts: cfg.checkHtmlScripts })
    if (checkErr) {
      notices.push(makeNotice(`[auto-check] ${checkErr}`, 'syntax check failed'))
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
  })
}
