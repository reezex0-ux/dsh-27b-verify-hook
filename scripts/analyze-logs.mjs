#!/usr/bin/env node
/**
 * Analyze dsh headless --json logs (*.log) or persisted session files (*.jsonl).
 * Reports step counts, tool error rates, KV cache ratio, repetition/max-token hits,
 * unmodified bash streaks, and which plugin notices actually fired.
 *
 * Usage:
 *   node scripts/analyze-logs.mjs <file-or-dir> [more-files...]
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'

import { extractBashSignature } from '../index.js'

function collectFiles(inputs) {
  const out = []
  for (const raw of inputs) {
    let st
    try {
      st = statSync(raw)
    } catch {
      continue
    }
    if (st.isFile()) {
      if (raw.endsWith('.log') || raw.endsWith('.jsonl') || entry.name.endsWith('.ndjson')) out.push(raw)
    } else if (st.isDirectory()) {
      for (const entry of readdirSync(raw, { withFileTypes: true })) {
        const full = join(raw, entry.name)
        if (entry.isDirectory()) {
          out.push(...collectFiles([full]))
        } else if (entry.name.endsWith('.log') || entry.name.endsWith('.jsonl') || entry.name.endsWith('.ndjson')) {
          out.push(full)
        }
      }
    }
  }
  return out.sort()
}

export function analyzeLogText(text, label = 'log') {
  const lines = text.split(/\r?\n/).filter((l) => l.trim())
  const stats = {
    label,
    steps: 0,
    tools: {},
    toolErrors: {},
    inTokens: 0,
    outTokens: 0,
    cacheTokens: 0,
    totalTokens: 0,
    maxTokensHits: 0,
    repetitionHits: 0,
    maxUnmodifiedBashStreak: 0,
    maxUnmodifiedBashSig: '',
    notices: {
      autoCheck: 0,
      autoVerifyHint: 0,
      loopHint: 0,
      editHeal: 0,
      recovery: 0,
      missingArtifact: 0,
      missingDep: 0,
      failureAdapt: 0,
      postErrorStall: 0,
      envBootstrap: 0,
      hangTimeout: 0,
      pace: 0,
      preStopVerify: 0,
      daemonDetach: 0,
    },
    finalReason: null,
  }

  const callMap = new Map()
  let curBashSig = ''
  let curBashStreak = 0

  for (const line of lines) {
    let d
    try {
      d = JSON.parse(line)
    } catch {
      continue
    }
    const rawStr = line
    if (rawStr.includes('[auto-check]')) stats.notices.autoCheck += 1
    if (rawStr.includes('[auto-verify hint]')) stats.notices.autoVerifyHint += 1
    if (rawStr.includes('[loop-hint]')) stats.notices.loopHint += 1
    if (rawStr.includes('[edit-heal]')) stats.notices.editHeal += 1
    if (rawStr.includes('[recovery]')) stats.notices.recovery += 1
    if (rawStr.includes('[missing-artifact]')) stats.notices.missingArtifact += 1
    if (rawStr.includes('[missing-dep]')) stats.notices.missingDep += 1
    if (rawStr.includes('[failure-adapt]')) stats.notices.failureAdapt += 1
    if (rawStr.includes('[post-error-stall]')) stats.notices.postErrorStall += 1
    if (rawStr.includes('[env-bootstrap]')) stats.notices.envBootstrap += 1
    if (rawStr.includes('[hang-timeout]')) stats.notices.hangTimeout += 1
    if (rawStr.includes('[pace]')) stats.notices.pace += 1
    if (rawStr.includes('[pre-stop-verify]')) stats.notices.preStopVerify += 1
    if (rawStr.includes('[daemon-detach]')) stats.notices.daemonDetach += 1

    const t = d.type
    if (t === 'status' && d.phase === 'step_start') {
      stats.steps = Math.max(stats.steps, Number(d.step || 0))
    }
    if (t === 'status' && d.phase === 'step_end' && d.usage) {
      const u = d.usage
      stats.inTokens += u.inputTokens || 0
      stats.outTokens += u.outputTokens || 0
      stats.cacheTokens += u.cacheReadTokens || 0
      stats.totalTokens += u.totalTokens || 0
    }
    if (t === 'tool_call') {
      const tool = d.tool || d.name || 'unknown'
      stats.tools[tool] = (stats.tools[tool] || 0) + 1
      if (d.callId) callMap.set(d.callId, tool)

      if (tool === 'edit' || tool === 'write') {
        curBashSig = ''
        curBashStreak = 0
      } else if (tool === 'bash' || tool === 'persistent_bash') {
        const cmd = d.input?.command || ''
        if (/(?:cat\s+.*>|tee\s|sed\s+-i|write_text)/.test(cmd)) {
          curBashSig = ''
          curBashStreak = 0
        } else {
          const sig = extractBashSignature(cmd)
          if (sig && sig === curBashSig) {
            curBashStreak += 1
          } else {
            curBashSig = sig
            curBashStreak = sig ? 1 : 0
          }
          if (curBashStreak > stats.maxUnmodifiedBashStreak) {
            stats.maxUnmodifiedBashStreak = curBashStreak
            stats.maxUnmodifiedBashSig = curBashSig
          }
        }
      }
    }
    if (t === 'tool_result') {
      const isErr = d.isError === true || d.status === 'error'
      if (isErr) {
        const tool = callMap.get(d.callId) || 'unknown'
        stats.toolErrors[tool] = (stats.toolErrors[tool] || 0) + 1
      }
    }
    if (t === 'text' && typeof d.text === 'string' && /the model kept repeating itself/i.test(d.text)) {
      stats.repetitionHits += 1
    }
    if ((t === 'status' && d.reason?.kind === 'max-tokens') || (t === 'final' && d.reason?.kind === 'max-tokens')) {
      stats.maxTokensHits += 1
    }
    if (t === 'final') {
      stats.finalReason = d.reason?.kind || String(d.reason || '')
    }
  }

  return stats
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('analyze-logs.mjs')) {
  const args = process.argv.slice(2)
  if (args.length === 0) {
    console.error('Usage: node scripts/analyze-logs.mjs <log-file-or-dir> [...]')
    process.exit(2)
  }
  const files = collectFiles(args)
  if (files.length === 0) {
    console.error('No .log or .jsonl files found.')
    process.exit(1)
  }

  console.log('| Log | Steps | Tools (err) | Cache % | Out tok | Repeat | MaxTok | Max Bash Streak | Final |')
  console.log('|---|---:|---|---:|---:|---:|---:|---|---|')
  for (const f of files) {
    const s = analyzeLogText(readFileSync(f, 'utf8'), basename(f))
    const totalCalls = Object.values(s.tools).reduce((a, b) => a + b, 0)
    const totalErrs = Object.values(s.toolErrors).reduce((a, b) => a + b, 0)
    const denom = s.inTokens + s.cacheTokens
    const cachePct = denom > 0 ? `${Math.round((s.cacheTokens / denom) * 100)}%` : '-'
    const streak = s.maxUnmodifiedBashStreak > 1 ? `${s.maxUnmodifiedBashStreak}x ${s.maxUnmodifiedBashSig}` : '-'
    const errDetail = totalErrs > 0 ? ` (${totalErrs} err: ${JSON.stringify(s.toolErrors)})` : ' (0 err)'
    console.log(
      `| ${s.label} | ${s.steps} | ${totalCalls}${errDetail} | ${cachePct} | ${s.outTokens} | ${s.repetitionHits} | ${s.maxTokensHits} | ${streak} | ${s.finalReason || '-'} |`,
    )
  }
}
