import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  apply,
  buildEditFailureHint,
  buildEnvironmentBootstrap,
  detectTextRepetition,
  extractBashSignature,
  extractBashWritePaths,
  extractResultFailure,
  isUndetachedBackgroundLaunch,
  runQuickCheck,
} from '../index.js'

function createMockCtx() {
  const listeners = new Map()
  return {
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
    },
    async emit(event, payload) {
      const fns = listeners.get(event) || []
      for (const fn of fns) {
        await fn(payload)
      }
    },
    async emitPostExecute(exec, result) {
      const fns = listeners.get('tools/post-execute') || []
      let current = { additionalContexts: [] }
      for (const fn of fns) {
        current = await fn(exec, result, async () => current)
      }
      return current
    },
    async emitPreStep(payload, baseDecision) {
      const fns = listeners.get('agent/pre-step') || []
      let idx = 0
      const run = async () => {
        if (idx >= fns.length) return baseDecision
        const fn = fns[idx++]
        return fn(payload, run)
      }
      return run()
    },
  }
}

function createMockAgent(cwd = process.cwd()) {
  const steered = []
  return {
    cwd,
    steered,
    steer(msg) {
      steered.push(msg)
    },
  }
}

test('extractBashWritePaths detects cat and tee targets while ignoring /tmp and /dev', () => {
  assert.deepEqual(extractBashWritePaths("cat > src/worlds.js << 'EOF'\nconst x = 1\nEOF"), ['src/worlds.js'])
  assert.deepEqual(extractBashWritePaths("cat << 'PYEOF' > build.py\nprint(1)\nPYEOF"), ['build.py'])
  assert.deepEqual(extractBashWritePaths('echo "{}" | tee config.json'), ['config.json'])
  assert.deepEqual(extractBashWritePaths('cat > /tmp/debug.js << EOF\nEOF'), [])
  assert.deepEqual(extractBashWritePaths('echo hi > /dev/null'), [])
})

test('extractBashSignature normalizes quoted browser paths and python scripts', () => {
  const s1 = extractBashSignature(
    '"/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" --headless=new --virtual-time-budget=20000 --dump-dom file:///deck.html',
  )
  const s2 = extractBashSignature(
    '"/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" --headless=new --virtual-time-budget=30000 --dump-dom file:///deck.html',
  )
  assert.equal(s1, 'brave browser')
  assert.equal(s1, s2)
  assert.equal(extractBashSignature('cd /repo && python3 scripts/deck_verify.py deck.html 10'), 'python3:deck_verify.py')
})

test('detectTextRepetition catches gateway messages, repeated lines, and inline loops without false positives', () => {
  assert.equal(detectTextRepetition('(The answer was stopped: the model kept repeating itself.)'), true)
  const repeatedLines = Array(5).fill('opts.notdef_outline = True # repeated config line').join('\n')
  assert.equal(detectTextRepetition(repeatedLines), true)
  const inlineLoop = "'Curve','CurvePath','CatmullRomCurve3','TubeGeometry',".repeat(4)
  assert.equal(detectTextRepetition(inlineLoop), true)
  assert.equal(detectTextRepetition('function add(a, b) {\n  return a + b;\n}\nconsole.log(add(1, 2));'), false)
})

test('buildEditFailureHint returns numbered excerpt around closest matching line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-heal-test-'))
  try {
    const f = join(dir, 'service.py')
    writeFileSync(f, 'def alpha():\n    x = 1\n    y = 2\n    return x + y\n', 'utf8')
    const hint = buildEditFailureHint(f, { old_string: 'def alpha():\n    x = 999\n' })
    assert.match(hint, /\[edit-heal\]/)
    assert.match(hint, /1: def alpha\(\):/)
    assert.match(hint, /2: {5}x = 1/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runQuickCheck validates JSON, JS, and HTML inline scripts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-hook-test-'))
  try {
    const goodJson = join(dir, 'ok.json')
    writeFileSync(goodJson, '{"a": 1}\n', 'utf8')
    assert.equal(await runQuickCheck(goodJson), null)

    const badJson = join(dir, 'bad.json')
    writeFileSync(badJson, '{"a": }\n', 'utf8')
    assert.match(await runQuickCheck(badJson), /JSON parse error/)

    const badJs = join(dir, 'bad.js')
    writeFileSync(badJs, 'function broken( {\n', 'utf8')
    assert.match(await runQuickCheck(badJs), /JavaScript syntax error/)

    const goodHtml = join(dir, 'ok.html')
    writeFileSync(
      goodHtml,
      '<html><script type="application/json">{"not":"js code"}</script><script>const x = 1 + 2;</script></html>',
      'utf8',
    )
    assert.equal(await runQuickCheck(goodHtml), null)

    const badHtml = join(dir, 'bad.html')
    writeFileSync(badHtml, '<html><script>const x = [1, 2;</script></html>', 'utf8')
    assert.match(await runQuickCheck(badHtml), /Inline <script> #1 syntax error/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Gate 1 differentiates thinking blowout from code truncation', async () => {
  const ctx = createMockCtx()
  apply(ctx)
  const agent = createMockAgent()

  await ctx.emit('agent/assistant-stream', { agent, frame: { type: 'start', turn: 1 } })
  await ctx.emit('agent/assistant-stream', {
    agent,
    frame: { type: 'chunk', chunk: { type: 'thinking', text: 'planning forever...', finishReason: 'length' } },
  })
  await ctx.emit('agent/turn-stopping', { agent, turn: 1 })

  assert.equal(agent.steered.length, 1)
  assert.match(agent.steered[0].content[0].text, /thinking hit max_tokens/i)

  await ctx.emit('agent/assistant-stream', { agent, frame: { type: 'start', turn: 1 } })
  await ctx.emit('agent/assistant-stream', {
    agent,
    frame: { type: 'chunk', chunk: { type: 'text', text: 'writing file', finishReason: 'max_tokens' } },
  })
  await ctx.emit('agent/turn-stopping', { agent, turn: 1 })

  assert.equal(agent.steered.length, 2)
  assert.match(agent.steered[1].content[0].text, /smaller modular files/i)
})

test('Gate 3 escalates gateway-agnostic repetition and halts on 3rd consecutive repeat', async () => {
  const ctx = createMockCtx()
  apply(ctx)
  const agent = createMockAgent()

  const repeatedChunk = Array(5).fill('opts.notdef_outline = True # repeated config line').join('\n')
  for (let i = 1; i <= 3; i++) {
    await ctx.emit('agent/assistant-stream', { agent, frame: { type: 'start', turn: 1 } })
    await ctx.emit('agent/assistant-stream', {
      agent,
      frame: { type: 'chunk', chunk: { type: 'text', text: repeatedChunk } },
    })
    await ctx.emit('agent/turn-stopping', { agent, turn: 1 })
  }

  assert.equal(agent.steered.length, 2)
  assert.match(agent.steered[0].content[0].text, /repetition/i)
  assert.match(agent.steered[1].content[0].text, /twice in a row/i)
})

test('Unmodified similar-bash loop hint fires once at threshold and resets on edit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-loop-test-'))
  try {
    const ctx = createMockCtx()
    apply(ctx, { unmodifiedBashLoopThreshold: 3 })
    const agent = createMockAgent(dir)

    for (const budget of [10000, 20000, 30000, 40000]) {
      const res = await ctx.emitPostExecute(
        {
          agent,
          name: 'bash',
          arguments: {
            command: `"/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" --virtual-time-budget=${budget} --dump-dom file:///deck.html`,
          },
        },
        { isError: false },
      )
      if (budget === 30000) {
        assert.equal(res.additionalContexts.length, 1)
        assert.match(res.additionalContexts[0].content[0].text, /\[loop-hint\]/)
      } else {
        assert.equal(res.additionalContexts.length, 0)
      }
    }

    const okJs = join(dir, 'ok.js')
    writeFileSync(okJs, 'export const ok = true;\n', 'utf8')
    await ctx.emitPostExecute({ agent, name: 'write', arguments: { file_path: okJs } }, { isError: false })

    // Read-only exploration commands (grep, ls, cat) must not trigger loop-hint
    for (let i = 0; i < 5; i++) {
      const grepRes = await ctx.emitPostExecute(
        { agent, name: 'bash', arguments: { command: `grep -n "foo${i}" src/app.js` } },
        { isError: false },
      )
      assert.equal(grepRes.additionalContexts.length, 0)
    }

    const afterEdit = await ctx.emitPostExecute(
      {
        agent,
        name: 'bash',
        arguments: { command: '"/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" --dump-dom file:///deck.html' },
      },
      { isError: false },
    )
    assert.equal(afterEdit.additionalContexts.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// --- v2.2 Zero-Noise Self-Harness Tests ---

test('extractResultFailure detects persistent-bash non-zero exits and classifies missing dep/artifact', () => {
  const ok = extractResultFailure(
    { name: 'bash' },
    { isError: false, content: [{ type: 'text', text: 'OK' }], value: { exitCode: 0 } },
  )
  assert.equal(ok.failed, false)

  const dep = extractResultFailure(
    { name: 'bash' },
    {
      isError: false,
      content: [{ type: 'text', text: "ModuleNotFoundError: No module named 'foo'\n[Command finished with exit code 1]" }],
    },
  )
  assert.equal(dep.failed, true)
  assert.equal(dep.kind, 'missing_dependency')
  assert.equal(dep.exitCode, 1)

  const art = extractResultFailure(
    { name: 'bash' },
    {
      isError: false,
      content: [{ type: 'text', text: "FileNotFoundError: [Errno 2] No such file or directory: 'data/schema.json'\n[exit code: 1]" }],
    },
  )
  assert.equal(art.failed, true)
  assert.equal(art.kind, 'missing_artifact')
})

test('missing-artifact and missing-dep fire once per error cycle and escalate on identical repeat failure', async () => {
  const ctx = createMockCtx()
  apply(ctx)
  const agent = createMockAgent()

  const r1 = await ctx.emitPostExecute(
    { agent, name: 'bash', arguments: { command: 'python3 -m unittest' } },
    {
      isError: false,
      content: [{ type: 'text', text: "FileNotFoundError: No such file or directory: 'data/schema.json'\n[Command finished with exit code 1]" }],
    },
  )
  assert.equal(r1.additionalContexts.length, 1)
  assert.match(r1.additionalContexts[0].content[0].text, /\[missing-artifact\]/)

  // Identical retry without edit -> escalates to [failure-adapt]
  const r2 = await ctx.emitPostExecute(
    { agent, name: 'bash', arguments: { command: 'python3 -m unittest' } },
    {
      isError: false,
      content: [{ type: 'text', text: "FileNotFoundError: No such file or directory: 'data/schema.json'\n[Command finished with exit code 1]" }],
    },
  )
  assert.equal(r2.additionalContexts.length, 1)
  assert.match(r2.additionalContexts[0].content[0].text, /\[failure-adapt\]/)

  // After a write, error cycle resets cleanly -> missing-dep can fire if next test hits ModuleNotFoundError
  await ctx.emitPostExecute({ agent, name: 'write', arguments: { file_path: 'data/schema.json' } }, { isError: false })
  const r3 = await ctx.emitPostExecute(
    { agent, name: 'bash', arguments: { command: 'python3 -m unittest' } },
    {
      isError: false,
      content: [{ type: 'text', text: "ModuleNotFoundError: No module named 'src.transform'\n[Command finished with exit code 1]" }],
    },
  )
  assert.equal(r3.additionalContexts.length, 1)
  assert.match(r3.additionalContexts[0].content[0].text, /\[missing-dep\]/)
})

test('clean read/grep/glob exploration stays zero-noise even over 8 steps', async () => {
  const ctx = createMockCtx()
  apply(ctx, { postErrorExploreThreshold: 4 })
  const agent = createMockAgent()

  for (let i = 0; i < 8; i++) {
    const res = await ctx.emitPostExecute(
      { agent, name: i % 2 === 0 ? 'read' : 'grep', arguments: { path: `file_${i}.py` } },
      { isError: false, content: [{ type: 'text', text: 'ok' }] },
    )
    assert.equal(res.additionalContexts.length, 0)
  }
})

test('post-error-stall fires ONLY after an error followed by N read/search steps without edits, and resets on write', async () => {
  const ctx = createMockCtx()
  apply(ctx, { postErrorExploreThreshold: 3 })
  const agent = createMockAgent()

  // Trigger a generic test failure (non-zero exit)
  const failRes = await ctx.emitPostExecute(
    { agent, name: 'bash', arguments: { command: 'pytest' } },
    { isError: false, content: [{ type: 'text', text: 'AssertionError: 1 != 2\n[Command finished with exit code 1]' }] },
  )
  assert.equal(failRes.additionalContexts.length, 0) // 1st generic failure stays zero-noise

  // 2 reads: still silent
  for (let i = 0; i < 2; i++) {
    const r = await ctx.emitPostExecute(
      { agent, name: 'read', arguments: { path: `a_${i}.py` } },
      { isError: false },
    )
    assert.equal(r.additionalContexts.length, 0)
  }

  // 3rd consecutive read after error without editing -> fires [post-error-stall] once
  const r3 = await ctx.emitPostExecute(
    { agent, name: 'grep', arguments: { pattern: 'foo' } },
    { isError: false },
  )
  assert.equal(r3.additionalContexts.length, 1)
  assert.match(r3.additionalContexts[0].content[0].text, /\[post-error-stall\]/)

  // 4th read does not spam
  const r4 = await ctx.emitPostExecute(
    { agent, name: 'read', arguments: { path: 'more.py' } },
    { isError: false },
  )
  assert.equal(r4.additionalContexts.length, 0)
})

// --- v2.3 Meta-Harness Turn-1 Environment Bootstrapping Tests ---

test('buildEnvironmentBootstrap captures depth-2 files while skipping node_modules and __pycache__', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-boot-test-'))
  try {
    mkdirSync(join(dir, 'src'), { recursive: true })
    mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true })
    mkdirSync(join(dir, '__pycache__'), { recursive: true })
    writeFileSync(join(dir, 'README.md'), 'hi\n', 'utf8')
    writeFileSync(join(dir, 'src', 'app.py'), 'x = 1\n', 'utf8')
    writeFileSync(join(dir, 'node_modules', 'pkg', 'index.js'), '', 'utf8')
    writeFileSync(join(dir, '__pycache__', 'app.pyc'), '', 'utf8')

    const snap = buildEnvironmentBootstrap(dir)
    assert.match(snap, /\[env-bootstrap\]/)
    assert.match(snap, /src\//)
    assert.match(snap, /app\.py/)
    assert.match(snap, /README\.md/)
    assert.doesNotMatch(snap, /node_modules/)
    assert.doesNotMatch(snap, /__pycache__/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('agent/pre-step injects env-bootstrap ONCE on turn 1 step 1 and never on later steps or resumed turns', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-boot-prestep-'))
  try {
    writeFileSync(join(dir, 'main.py'), 'print(1)\n', 'utf8')
    const ctx = createMockCtx()
    apply(ctx)
    const agent = createMockAgent(dir)
    const userMsg = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'fix bug' }] }

    const d1 = await ctx.emitPreStep(
      { agent, messages: [userMsg], turn: 1, step: 1 },
      { kind: 'enter', messages: [userMsg] },
    )
    assert.equal(d1.messages.length, 2)
    assert.match(d1.messages[1].content[0].text, /\[env-bootstrap\]/)
    assert.match(d1.messages[1].content[0].text, /main\.py/)

    // Step 2 of same turn -> must NOT re-inject
    const d2 = await ctx.emitPreStep(
      { agent, messages: [], turn: 1, step: 2 },
      { kind: 'enter', messages: [{ role: 'tool', content: [] }] },
    )
    assert.equal(d2.messages.length, 1)

    // Turn 2 on a resumed/continuing session -> must NOT re-inject
    const d3 = await ctx.emitPreStep(
      { agent, messages: [userMsg], turn: 2, step: 1 },
      { kind: 'enter', messages: [userMsg] },
    )
    assert.equal(d3.messages.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// --- v2.4 Size-Aware Bootstrap & Hang-Timeout Guard Tests ---

test('buildEnvironmentBootstrap annotates large files (>=16KB) without cluttering small files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-boot-large-'))
  try {
    mkdirSync(join(dir, 'data'), { recursive: true })
    writeFileSync(join(dir, 'small.py'), 'print(1)\n', 'utf8')
    writeFileSync(join(dir, 'data', 'big.ndjson'), 'x'.repeat(24 * 1024), 'utf8')

    const snap = buildEnvironmentBootstrap(dir)
    assert.match(snap, /- small\.py(?:\r?\n|$)/)
    assert.doesNotMatch(snap, /small\.py \(/)
    assert.match(snap, /big\.ndjson \(24 KB — large file: use head\/grep or read offset\/limit\)/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('hang-timeout guard fires on job_kill and exit code 124 / signal kills', async () => {
  const ctx = createMockCtx()
  apply(ctx)
  const agent = createMockAgent()

  const r1 = await ctx.emitPostExecute(
    { agent, name: 'job_kill', arguments: { job_id: 'bash-123' } },
    { isError: false, content: [{ type: 'text', text: 'cancelled' }] },
  )
  assert.equal(r1.additionalContexts.length, 1)
  assert.match(r1.additionalContexts[0].content[0].text, /\[hang-timeout\]/)

  const r2 = await ctx.emitPostExecute(
    { agent, name: 'bash', arguments: { command: 'timeout 10s pytest' } },
    { isError: false, content: [{ type: 'text', text: '[Command finished with exit code 124]' }] },
  )
  assert.equal(r2.additionalContexts.length, 1)
  assert.match(r2.additionalContexts[0].content[0].text, /\[hang-timeout\]/)
})

test('buildEditFailureHint locates already-present replacement text when old_string is absent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vh-edit-already-'))
  try {
    const file = join(dir, 'sample.py')
    writeFileSync(file, 'line1\nconst_ok = True\nvalue = 42\n', 'utf8')
    const hint = buildEditFailureHint(file, {
      old_string: 'const_old = False',
      new_string: 'const_ok = True',
    })
    assert.ok(hint, 'expected non-null hint when replacement text already exists')
    assert.ok(hint.includes('[edit-heal]'))
    assert.ok(hint.includes('already appears in'))
    assert.ok(hint.includes('line 2'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pace guard stays silent on short runs and fires once at mid and late step thresholds', async () => {
  const ctx = createMockCtx()
  apply(ctx, { enableEnvBootstrap: false, enablePaceGuard: true, paceMidStep: 4, paceLateStep: 7 })
  const agent = { cwd: process.cwd() }
  const base = { kind: 'allow', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }

  const d1 = await ctx.emitPreStep({ agent, messages: [{ source: { kind: 'user' } }], turn: 1, step: 1 }, base)
  const d2 = await ctx.emitPreStep({ agent, messages: [], turn: 1, step: 2 }, base)
  assert.equal(d1.messages.length, 1)
  assert.equal(d2.messages.length, 1)

  const d4 = await ctx.emitPreStep({ agent, messages: [], turn: 1, step: 4 }, base)
  assert.equal(d4.messages.length, 2)
  assert.ok(d4.messages[1].content[0].text.includes('[pace]'))

  // Does not repeat mid notice on step 5
  const d5 = await ctx.emitPreStep({ agent, messages: [], turn: 1, step: 5 }, base)
  assert.equal(d5.messages.length, 1)

  // Fires late notice once at step 7
  const d7 = await ctx.emitPreStep({ agent, messages: [], turn: 1, step: 7 }, base)
  assert.equal(d7.messages.length, 2)
  assert.ok(d7.messages[1].content[0].text.includes('Budget nearly exhausted'))

  // Does not repeat late notice on step 8
  const d8 = await ctx.emitPreStep({ agent, messages: [], turn: 1, step: 8 }, base)
  assert.equal(d8.messages.length, 1)
})

test('pace guard honors DSH_TURN_BUDGET_S wall-clock ratio instead of firing early on step count', async () => {
  const prev = process.env.DSH_TURN_BUDGET_S
  try {
    process.env.DSH_TURN_BUDGET_S = '900'
    const ctx = createMockCtx()
    apply(ctx, { enableEnvBootstrap: false, enablePaceGuard: true, paceMidStep: 4, paceLateStep: 7 })
    const agent = { cwd: process.cwd() }
    const base = { kind: 'allow', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }

    await ctx.emitPreStep({ agent, messages: [{ source: { kind: 'user' } }], turn: 1, step: 1 }, base)
    for (let s = 2; s <= 25; s++) {
      const d = await ctx.emitPreStep({ agent, messages: [], turn: 1, step: s }, base)
      assert.equal(d.messages.length, 1, `should not fire early pace notice on step ${s} with 900s budget`)
    }
  } finally {
    if (prev === undefined) delete process.env.DSH_TURN_BUDGET_S
    else process.env.DSH_TURN_BUDGET_S = prev
  }
})

test('Gate 4 pre-stop-verify stays silent on short/low-edit tasks and fires once on non-trivial multi-edit work', async () => {
  const prev = process.env.DSH_TURN_BUDGET_S
  delete process.env.DSH_TURN_BUDGET_S
  try {
    const ctx = createMockCtx()
    apply(ctx, { enableEnvBootstrap: false, enablePaceGuard: false, enablePreStopVerify: true, preStopMinSteps: 5, preStopMinEdits: 2 })
    const agent = createMockAgent()
    const base = { kind: 'allow', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }

    // Short task (step 3, 2 edits): should stay silent
    await ctx.emitPreStep({ agent, messages: [{ source: { kind: 'user' } }], turn: 1, step: 1 }, base)
    await ctx.emitPostExecute({ agent, name: 'edit', arguments: { path: 'a.txt' } }, { isError: false, content: [{ type: 'text', text: 'ok' }] })
    await ctx.emitPostExecute({ agent, name: 'edit', arguments: { path: 'a.txt' } }, { isError: false, content: [{ type: 'text', text: 'ok' }] })
    await ctx.emitPreStep({ agent, messages: [], turn: 1, step: 3 }, base)
    await ctx.emit('agent/assistant-stream', { agent, frame: { type: 'start', turn: 1 } })
    await ctx.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'text_delta', text: 'Done' } } })
    await ctx.emit('agent/turn-stopping', { agent, turn: 1 })
    assert.equal(agent.steered.length, 0, 'should not fire below preStopMinSteps')

    // Non-trivial task (step 5, 2 edits): should fire ONCE
    await ctx.emitPreStep({ agent, messages: [], turn: 1, step: 5 }, base)
    await ctx.emit('agent/assistant-stream', { agent, frame: { type: 'start', turn: 1 } })
    await ctx.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'text_delta', text: 'Done' } } })
    await ctx.emit('agent/turn-stopping', { agent, turn: 1 })
    assert.equal(agent.steered.length, 1)
    assert.match(agent.steered[0].content[0].text, /\[pre-stop-verify\]/)

    // Second stop attempt on same turn: must NOT fire again
    await ctx.emitPreStep({ agent, messages: [], turn: 1, step: 6 }, base)
    await ctx.emit('agent/assistant-stream', { agent, frame: { type: 'start', turn: 1 } })
    await ctx.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'text_delta', text: 'Really done' } } })
    await ctx.emit('agent/turn-stopping', { agent, turn: 1 })
    assert.equal(agent.steered.length, 1)
  } finally {
    if (prev !== undefined) process.env.DSH_TURN_BUDGET_S = prev
  }
})

test('Gate 4 pre-stop-verify skips when wall-clock budget is nearly exhausted', async () => {
  const prev = process.env.DSH_TURN_BUDGET_S
  try {
    process.env.DSH_TURN_BUDGET_S = '0.001'
    const ctx = createMockCtx()
    apply(ctx, { enableEnvBootstrap: false, enablePaceGuard: false, enablePreStopVerify: true, preStopMinSteps: 2, preStopMinEdits: 1 })
    const agent = createMockAgent()
    const base = { kind: 'allow', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }

    await ctx.emitPreStep({ agent, messages: [{ source: { kind: 'user' } }], turn: 1, step: 1 }, base)
    await ctx.emitPostExecute({ agent, name: 'write', arguments: { path: 'a.txt' } }, { isError: false, content: [{ type: 'text', text: 'ok' }] })
    await new Promise((r) => setTimeout(r, 15))
    await ctx.emitPreStep({ agent, messages: [], turn: 1, step: 2 }, base)
    await ctx.emit('agent/assistant-stream', { agent, frame: { type: 'start', turn: 1 } })
    await ctx.emit('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'text_delta', text: 'Done' } } })
    await ctx.emit('agent/turn-stopping', { agent, turn: 1 })
    assert.equal(agent.steered.length, 0, 'should skip pre-stop-verify when >=80% budget elapsed')
  } finally {
    if (prev === undefined) delete process.env.DSH_TURN_BUDGET_S
    else process.env.DSH_TURN_BUDGET_S = prev
  }
})

test('daemon-detach guard fires once for plain nohup/& background launch and stays silent for setsid or sync commands', async () => {
  assert.equal(isUndetachedBackgroundLaunch('nohup python3 app.py >/tmp/a.log 2>&1 &'), true)
  assert.equal(isUndetachedBackgroundLaunch('nohup python3 -m http.server 8080 \\\n  >/tmp/a.log 2>&1 &'), true)
  assert.equal(isUndetachedBackgroundLaunch('python3 app.py >/tmp/a.log 2>&1 &'), true)
  assert.equal(isUndetachedBackgroundLaunch('setsid python3 app.py </dev/null >/tmp/a.log 2>&1 &'), false)
  assert.equal(isUndetachedBackgroundLaunch('python3 test.py && echo ok'), false)

  const ctx = createMockCtx()
  apply(ctx, { enableEnvBootstrap: false, enableDaemonDetachGuard: true })
  const agent = createMockAgent()

  const rSync = await ctx.emitPostExecute(
    { agent, name: 'bash', arguments: { command: 'python3 test.py' } },
    { isError: false, content: [{ type: 'text', text: 'ok' }] },
  )
  assert.equal(rSync.additionalContexts.length, 0)

  const rNohup = await ctx.emitPostExecute(
    { agent, name: 'bash', arguments: { command: 'nohup python3 app.py >/tmp/a.log 2>&1 &' } },
    { isError: false, content: [{ type: 'text', text: '' }] },
  )
  assert.equal(rNohup.additionalContexts.length, 1)
  assert.match(rNohup.additionalContexts[0].content[0].text, /\[daemon-detach\]/)

  // Does not fire twice in same turn
  const rNohup2 = await ctx.emitPostExecute(
    { agent, name: 'bash', arguments: { command: 'nohup python3 other.py >/tmp/b.log 2>&1 &' } },
    { isError: false, content: [{ type: 'text', text: '' }] },
  )
  assert.equal(rNohup2.additionalContexts.length, 0)

  // Also catches plain nohup/& written into a .sh script via write tool
  const ctx2 = createMockCtx()
  apply(ctx2, { enableEnvBootstrap: false, enableDaemonDetachGuard: true })
  const agent2 = createMockAgent()
  const rSh = await ctx2.emitPostExecute(
    { agent: agent2, name: 'write', arguments: { path: '/tmp/start.sh', content: '#!/bin/bash\nnohup python3 -m http.server 8080 >/tmp/w.log 2>&1 &\n' } },
    { isError: false, content: [{ type: 'text', text: 'Created file' }] },
  )
  assert.equal(rSh.additionalContexts.length, 1)
  assert.match(rSh.additionalContexts[0].content[0].text, /\[daemon-detach\]/)
})
