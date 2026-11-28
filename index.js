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

const EDIT_TOOL_PATTERNS = [
  /^mcp__hashline__(patch|write|rename_file)$/,
  /^(edit|write|str_replace_editor|apply_patch)$/,
]

const VERIFY_CMD_RE =
  /\b(pytest|vitest|jest|tsc|pyright|mypy|ruff|flake8|eslint|cargo\s+(check|test)|go\s+test|unittest|node\s+--test|python3?\s+.*test|npm\s+(test|run\s+(test|lint|typecheck|check|build))|pnpm\s+(test|run\s+(test|lint|typecheck|check|build)))\b/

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

function extractEditedPath(toolName, args) {
  if (!args || typeof args !== 'object') return null
  if (toolName === 'mcp__hashline__patch' && args.dry_run === true) return null
  if (toolName === 'mcp__hashline__rename_file') {
    return typeof args.dst === 'string' ? args.dst : null
  }
  for (const key of ['file', 'file_path', 'path']) {
    if (typeof args[key] === 'string' && args[key].trim()) return args[key].trim()
  }
  return null
}

function isEditTool(toolName) {
  return EDIT_TOOL_PATTERNS.some((re) => re.test(toolName))
}

/**
 * Extract likely target file paths written by shell commands like:
 *   cat > src/app.js << 'EOF'
 *   cat << 'EOF' > src/app.js
 *   tee src/app.py << 'EOF'
 */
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

/**
 * Normalize a read-only/check shell command into a coarse signature so minor flag tweaks
 * (e.g. changing --virtual-time-budget=20000 to 30000) still register as the same loop.
 */
export function extractBashSignature(cmdStr) {
  if (typeof cmdStr !== 'string') return ''
  let s = cmdStr.split(/\r?\n/, 1)[0].trim()
  if (!s) return ''

  // Strip leading env assignments or "cd ... &&" prefixes
  s = s.replace(/^(?:(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)+/, '')
  s = s.replace(/^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*&&\s*/, '')

  // Extract first token (supporting quoted paths like "/Applications/Brave Browser.app/.../Brave Browser")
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

  // Include script or subcommand for generic runners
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
  if (VERIFY_CMD_RE.test(cmdStr)) return false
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

function findProjectRoot(startDir) {
  const home = resolve(homedir())
  const stopAt = new Set(['/', dirname(home), home, join(home, 'workspaces')])
  let cur = resolve(startDir)
  for (let depth = 0; depth < 6; depth++) {
    if (
      existsSync(join(cur, 'package.json')) ||
      existsSync(join(cur, 'pyproject.toml')) ||
      existsSync(join(cur, 'pytest.ini')) ||
      existsSync(join(cur, 'tsconfig.json')) ||
      existsSync(join(cur, 'Cargo.toml')) ||
      existsSync(join(cur, 'go.mod')) ||
      existsSync(join(cur, '.git')) ||
      existsSync(join(cur, 'tests'))
    ) {
      return cur
    }
    if (stopAt.has(cur)) break
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return null
}

export function detectProjectVerifyCommands(filePath) {
  const root = findProjectRoot(dirname(filePath))
  if (!root) return null

  const cmds = []
  const pkgPath = join(root, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
      const scripts = pkg?.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {}
      const runner = existsSync(join(root, 'pnpm-lock.yaml')) ? 'pnpm' : 'npm run'
      for (const scriptName of ['typecheck', 'check', 'lint', 'test']) {
        if (typeof scripts[scriptName] === 'string' && !scripts[scriptName].includes('no test specified')) {
          cmds.push(scriptName === 'test' && runner === 'npm run' ? 'npm test' : `${runner} ${scriptName}`)
        }
      }
    } catch {
      // ignore
    }
  }

  if (existsSync(join(root, 'tsconfig.json')) && existsSync(join(root, 'node_modules', '.bin', 'tsc'))) {
    if (!cmds.some((c) => c.includes('typecheck') || c.includes('tsc'))) {
      cmds.push('./node_modules/.bin/tsc --noEmit')
    }
  }

  if (existsSync(join(root, 'pyproject.toml')) || existsSync(join(root, 'pytest.ini'))) {
    const venvPytest = join(root, '.venv', 'bin', 'pytest')
    cmds.push(existsSync(venvPytest) ? `${venvPytest} -q` : 'pytest -q')
  } else if (existsSync(join(root, 'tests'))) {
    cmds.push('python3 -m unittest discover -s tests')
  }

  if (existsSync(join(root, 'Cargo.toml'))) cmds.push('cargo check')
  if (existsSync(join(root, 'go.mod'))) cmds.push('go test ./...')

  const unique = [...new Set(cmds)].slice(0, 3)
  if (unique.length === 0) return null
  return { root, commands: unique }
}

function makeAgentState() {
  return {
    turn: -1,
    editedFiles: new Set(),
    verifiedAfterLastEdit: false,
    lastVerifyCommands: [],
    lastProjectRoot: null,
    // Recovery counters reset per user turn
    emptyRecoveries: 0,
    truncationRecoveries: 0,
    repeatRecoveries: 0,
    consecutiveRepeats: 0,
    // Unmodified similar-bash loop tracker
    unmodifiedBashSig: null,
    unmodifiedBashCount: 0,
    loopHintEmitted: false,
    // Last assistant stream telemetry
    stepHasText: false,
    stepHasThinking: false,
    stepHasToolCall: false,
    stepTruncated: false,
    stepRepeated: false,
    // Per-session hinted project roots for post-edit hint
    hintedRoots: new Set(),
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
      st.editedFiles.clear()
      st.verifiedAfterLastEdit = false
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

  // Track user-turn boundaries
  ctx.on('agent/pre-step', async ({ agent, messages, turn }, next) => {
    const st = getState(agent)
    if (Array.isArray(messages) && messages.some((m) => m?.source?.kind === 'user')) {
      resetTurn(st, turn)
    }
    return next()
  })

  // Observe assistant stream to detect thinking-only, max-tokens truncation, and repetition-guard stops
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
      return
    }
    if (frame.type === 'chunk' && frame.chunk) {
      const ch = frame.chunk
      const ctype = String(ch.type || '')
      if (ctype.includes('text') && typeof (ch.text ?? ch.delta) === 'string' && (ch.text ?? ch.delta).trim()) {
        const t = ch.text ?? ch.delta
        st.stepHasText = true
        if (cfg.repetitionPatterns.some((re) => re.test(t))) {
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

  // Post-tool execution: quick syntax checks (edit/write & bash writes), project hint, and bash-loop detection
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const downstream = await next()
    if (!exec?.agent) return downstream
    const st = getState(exec.agent)

    if (!result?.isError) {
      st.consecutiveRepeats = 0
    }

    if (exec.name === 'bash' || exec.name === 'persistent_bash') {
      const cmdStr = typeof exec.arguments?.command === 'string' ? exec.arguments.command : ''
      if (VERIFY_CMD_RE.test(cmdStr) && !result?.isError) {
        st.verifiedAfterLastEdit = true
      }

      const notices = []
      const bashWritten = extractBashWritePaths(cmdStr)
      if (bashWritten.length > 0 || isLikelyBashWrite(cmdStr)) {
        st.editedFiles.add(bashWritten[0] || '(via bash)')
        st.verifiedAfterLastEdit = false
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
        if (sig) {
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

    if (result?.isError) return downstream
    if (!isEditTool(exec.name)) return downstream

    const rawPath = extractEditedPath(exec.name, exec.arguments)
    if (!rawPath) return downstream

    const absPath = resolveAgentPath(exec.agent, rawPath)
    st.editedFiles.add(absPath)
    st.verifiedAfterLastEdit = false
    resetUnmodifiedBashLoop(st)

    const notices = []
    const checkErr = await runQuickCheck(absPath, { checkHtmlScripts: cfg.checkHtmlScripts })
    if (checkErr) {
      notices.push(makeNotice(`[auto-check] ${checkErr}`, 'syntax check failed'))
    }

    const detected = detectProjectVerifyCommands(absPath)
    if (detected) {
      st.lastProjectRoot = detected.root
      st.lastVerifyCommands = detected.commands
      if (!st.hintedRoots.has(detected.root)) {
        st.hintedRoots.add(detected.root)
        notices.push(
          makeNotice(
            `[auto-verify hint] Project verification commands in ${detected.root}: ${detected.commands.join(' | ')}.`,
            'verify command hint',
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

  // Stop-boundary safety-net recoveries via official agent.steer() (no verify-on-stop gate)
  ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
    if (!agent || signal?.aborted || typeof agent.steer !== 'function') return
    const st = getState(agent)
    if (st.turn !== turn) return

    // Gate 3: gateway repetition-guard stop recovery with consecutive escalation
    // Checked before Gate 1 because some gateways also report finish_reason=length on repetition cutoff.
    if (st.stepRepeated) {
      st.consecutiveRepeats += 1
      if (
        st.repeatRecoveries < cfg.maxRepeatRecoveries &&
        st.consecutiveRepeats <= cfg.maxConsecutiveRepeats
      ) {
        st.repeatRecoveries += 1
        const msg =
          st.consecutiveRepeats === 1
            ? '[recovery] Your previous response was stopped by the repetition guard. Rewrite that step cleanly and concisely without repeating lines or lists, calling tools directly.'
            : '[recovery] Your response hit the repetition guard twice in a row. Stop repeating the same pattern or long attribute list—switch to a shorter approach, a CLI one-liner, or a small modular file (<200 lines).'
        agent.steer(makeNotice(msg, 'repetition recovery'))
      }
      // On 3rd+ consecutive repeat, allow clean stop rather than burning tokens in a poisoned-history attractor.
      return
    }

    // Gate 1: max-tokens truncation recovery (differentiates thinking blowout vs code/tool truncation)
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
