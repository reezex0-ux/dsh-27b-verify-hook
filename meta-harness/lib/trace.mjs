import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const NOTICE_TAGS = [
  '[auto-check]',
  '[edit-heal]',
  '[loop-hint]',
  '[missing-artifact]',
  '[missing-dep]',
  '[failure-adapt]',
  '[post-error-stall]',
  '[env-bootstrap]',
  '[hang-timeout]',
  '[recovery]',
]

function extractNoticesFromString(str) {
  if (!str) return []
  const found = []
  for (const tag of NOTICE_TAGS) {
    if (str.includes(tag)) found.push(tag)
  }
  return found
}

function previewArgs(args, maxLen = 150) {
  if (args == null) return ''
  let s = ''
  if (typeof args === 'string') s = args
  else {
    try {
      s = JSON.stringify(args)
    } catch {
      s = String(args)
    }
  }
  s = s.replace(/\s+/g, ' ').trim()
  return s.length > maxLen ? s.slice(0, maxLen) + '...' : s
}

function extractTextSnippet(content, maxLen = 240) {
  if (!content) return ''
  let s = ''
  if (typeof content === 'string') s = content
  else if (Array.isArray(content)) {
    s = content
      .map((c) => (typeof c === 'string' ? c : c?.text || c?.content || ''))
      .filter(Boolean)
      .join(' ')
  } else if (typeof content === 'object') {
    s = content.text || content.output || content.stdout || content.stderr || content.result || JSON.stringify(content)
  }
  s = String(s).replace(/\s+/g, ' ').trim()
  return s.length > maxLen ? s.slice(0, maxLen) + '...' : s
}

export function parseTraceNdjson(rawText) {
  const events = []
  const steps = []
  const callIdToTool = new Map()
  let currentStep = null
  let finalEvent = null

  const ensureStep = (num) => {
    if (!currentStep || (num != null && currentStep.step !== num)) {
      currentStep = {
        step: num ?? steps.length + 1,
        thinkingChars: 0,
        textChars: 0,
        textPreview: '',
        toolCalls: [],
        toolResults: [],
        notices: [],
        stopReason: null,
        usage: null,
      }
      steps.push(currentStep)
    }
    return currentStep
  }

  for (const line of String(rawText || '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    let d
    try {
      d = JSON.parse(trimmed)
    } catch {
      continue
    }
    events.push(d)
    const rawNotices = extractNoticesFromString(trimmed)

    if (d.type === 'status' && d.phase === 'step_start') {
      ensureStep(d.step)
    } else if (d.type === 'status' && d.phase === 'step_end') {
      const st = ensureStep(d.step)
      if (d.usage) st.usage = d.usage
    } else if (d.type === 'status' && d.phase === 'turn_end') {
      if (currentStep && d.reason) currentStep.stopReason = d.reason?.kind || String(d.reason)
    } else if (d.type === 'thinking') {
      const st = ensureStep(currentStep?.step)
      st.thinkingChars += String(d.text || d.thinking || '').length
    } else if (d.type === 'text') {
      const st = ensureStep(currentStep?.step)
      const txt = String(d.text || '')
      st.textChars += txt.length
      if (!st.textPreview && txt.trim()) st.textPreview = txt.replace(/\s+/g, ' ').trim().slice(0, 200)
    } else if (d.type === 'tool_call') {
      const st = ensureStep(currentStep?.step)
      const toolName = d.tool || d.name || 'unknown'
      if (d.callId) callIdToTool.set(d.callId, toolName)
      st.toolCalls.push({
        callId: d.callId || null,
        name: toolName,
        args: previewArgs(d.input ?? d.arguments),
      })
    } else if (d.type === 'tool_result') {
      const st = ensureStep(currentStep?.step)
      const toolName = d.tool || d.toolName || (d.callId ? callIdToTool.get(d.callId) : null) || 'unknown'
      const snippet = extractTextSnippet(d.result ?? d.error ?? d.content, 260)
      const isErr =
        d.status === 'error' ||
        d.status === 'failed' ||
        Boolean(d.isError) ||
        /\bexit(?:ed with)?\s*code\s*[1-9]\d*\b/i.test(snippet) ||
        /^Error:/i.test(snippet)
      st.toolResults.push({
        callId: d.callId || null,
        toolName,
        isError: isErr,
        snippet,
        notices: extractNoticesFromString(snippet),
      })
    } else if (d.type === 'message' && d.role === 'assistant') {
      const st = ensureStep(currentStep?.step)
      if (d.stopReason) st.stopReason = d.stopReason
      if (d.usage) st.usage = d.usage
      const blocks = Array.isArray(d.content) ? d.content : []
      for (const b of blocks) {
        if (b.type === 'thinking') {
          st.thinkingChars += String(b.thinking || b.text || '').length
        } else if (b.type === 'text') {
          const txt = String(b.text || '')
          st.textChars += txt.length
          if (!st.textPreview && txt.trim()) st.textPreview = txt.replace(/\s+/g, ' ').trim().slice(0, 200)
        } else if (b.type === 'toolCall' || b.type === 'tool_use') {
          st.toolCalls.push({
            name: b.name || 'unknown',
            args: previewArgs(b.arguments ?? b.input),
          })
        }
      }
    } else if (d.type === 'message' && (d.role === 'toolResult' || d.role === 'tool')) {
      const st = ensureStep(currentStep?.step)
      const snippet = extractTextSnippet(d.content, 240)
      const isErr = Boolean(d.isError) || /\bexit(?:ed with)?\s*code\s*[1-9]\d*\b/i.test(snippet)
      st.toolResults.push({
        toolName: d.toolName || d.name || 'unknown',
        isError: isErr,
        snippet,
        notices: extractNoticesFromString(snippet),
      })
    } else if (d.type === 'final') {
      finalEvent = {
        reason: d.reason?.kind || String(d.reason || ''),
        textPreview: String(d.text || '').replace(/\s+/g, ' ').trim().slice(0, 300),
      }
    }

    if (rawNotices.length > 0) {
      const st = ensureStep(currentStep?.step)
      for (const n of rawNotices) {
        if (!st.notices.includes(n)) st.notices.push(n)
      }
    }
  }

  return {
    eventCount: events.length,
    stepCount: steps.length,
    steps,
    final: finalEvent,
  }
}

export function formatTraceSummary(parsed, opts = {}) {
  const lines = []
  let steps = parsed.steps || []
  if (opts.step != null) {
    steps = steps.filter((s) => s.step === opts.step)
  }
  if (opts.errorsOnly) {
    steps = steps.filter(
      (s) =>
        s.toolResults.some((r) => r.isError) ||
        s.notices.length > 0 ||
        (s.stopReason && s.stopReason !== 'toolUse' && s.stopReason !== 'stop' && s.stopReason !== 'completed'),
    )
  }
  if (opts.tail > 0 && steps.length > opts.tail) {
    steps = steps.slice(-opts.tail)
  }
  for (const s of steps) {
    const usageStr = s.usage
      ? `tok(in=${s.usage.inputTokens ?? s.usage.input ?? 0},out=${s.usage.outputTokens ?? s.usage.output ?? 0})`
      : ''
    const noticeStr = s.notices.length ? ` notices=${s.notices.join(',')}` : ''
    lines.push(
      `Step ${s.step}: think=${s.thinkingChars}c text=${s.textChars}c stop=${s.stopReason || '-'} ${usageStr}${noticeStr}`.trim(),
    )
    if (s.textPreview) lines.push(`  assistant: ${s.textPreview}`)
    for (const tc of s.toolCalls) {
      lines.push(`  call -> ${tc.name}(${tc.args})`)
    }
    for (const tr of s.toolResults) {
      const flag = tr.isError ? 'ERR' : 'OK'
      lines.push(`  res  [${flag}] ${tr.toolName}: ${tr.snippet}`)
    }
  }
  if (parsed.final) {
    lines.push(`FINAL (${parsed.final.reason}): ${parsed.final.textPreview}`)
  }
  return lines.join('\n')
}

export function summarizeRunFailures(runDir, taskFilter = null) {
  const scoresPath = join(runDir, 'scores.json')
  if (!existsSync(scoresPath)) return []
  const scores = JSON.parse(readFileSync(scoresPath, 'utf8'))
  const tracesDir = join(runDir, 'traces')
  const traceFiles = existsSync(tracesDir) ? readdirSync(tracesDir) : []

  const failures = []
  for (const r of scores.results || []) {
    if (taskFilter && r.id !== taskFilter && r.name !== taskFilter) continue
    if (r.passed >= r.total && !r.timedOut && !taskFilter) continue
    const traceFile = traceFiles.find((f) => f.startsWith(`${r.id}_`) && f.endsWith('.ndjson'))
    const tracePath = traceFile ? join(tracesDir, traceFile) : null
    const parsed = tracePath && existsSync(tracePath) ? parseTraceNdjson(readFileSync(tracePath, 'utf8')) : null

    const errorTimeline = []
    if (parsed) {
      for (const s of parsed.steps) {
        for (const tr of s.toolResults) {
          if (tr.isError || tr.notices.length > 0) {
            errorTimeline.push({
              step: s.step,
              tool: tr.toolName,
              isError: tr.isError,
              notices: tr.notices,
              snippet: tr.snippet,
            })
          }
        }
      }
    }

    failures.push({
      id: r.id,
      name: r.name,
      split: r.split,
      passed: r.passed,
      total: r.total,
      elapsedS: r.elapsedS,
      steps: r.steps,
      calls: r.calls,
      editErrs: r.editErrs,
      repetitionHits: r.repetitionHits,
      maxTokensHits: r.maxTokensHits,
      timedOut: r.timedOut,
      finalReason: r.finalReason,
      failDetail: r.detail,
      notices: r.notices,
      tracePath: traceFile ? `traces/${traceFile}` : null,
      errorTimeline: errorTimeline.slice(0, 15),
      finalText: parsed?.final?.textPreview || '',
    })
  }
  return failures
}
