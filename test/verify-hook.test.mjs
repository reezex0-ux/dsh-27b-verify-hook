import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  apply,
  buildEditFailureHint,
  detectTextRepetition,
  extractBashSignature,
  extractBashWritePaths,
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
