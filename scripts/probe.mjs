// Local, read-only probe for the usage core. Run: node scripts/probe.mjs [sessionId|file]
import path from 'node:path'
import fs from 'node:fs'
import {
  SessionUsage,
  findSessionFile,
  findLatestSessionFile,
  fmtTokens,
  fmtDuration,
  scanSubagents
} from '../src/usage/jsonl.mjs'

const arg = process.argv[2]
let file = null
if (arg) {
  file = fs.existsSync(arg) ? path.resolve(arg) : findSessionFile(arg)
} else {
  file = findLatestSessionFile()
}
if (!file) {
  console.error('No Claude session transcript found.')
  process.exit(1)
}

const su = new SessionUsage(file)
const rows = su.poll()
const snap = su.snapshot(Date.now())
const sub = scanSubagents(file, { sinceTs: snap.lastPrompt?.ts ?? 0 })

const out = {
  ...snap,
  subagents: {
    files: sub.files,
    calls: sub.calls,
    sessionTotalTokens: sub.sessionTotalTokens,
    turnCalls: sub.turnCalls,
    turnTotalTokens: sub.turnTotalTokens
  }
}
console.log(JSON.stringify(out, null, 2))
console.log('\n--- human summary ---')
console.log('file          :', file)
console.log('rows ingested:', rows, 'prompts:', snap.prompts, 'running:', snap.running)
if (snap.turn?.calls) {
  const t = snap.turn
  console.log(
    'current turn  :',
    t.calls, 'calls |',
    'out', fmtTokens(t.usage.outputTokens),
    '| in', fmtTokens(t.usage.inputTokens),
    '| cache', fmtTokens(t.usage.cacheRead + t.usage.cacheCreation),
    '| api', fmtDuration(t.apiMs),
    '| rate', t.rate, 'tok/s | wall', t.wallRate, 'tok/s'
  )
}
if (snap.lastCompletedTurn?.calls) {
  const t = snap.lastCompletedTurn
  console.log(
    'last turn     :',
    t.calls, 'calls |',
    'out', fmtTokens(t.usage.outputTokens),
    '| cost', t.costUSD != null ? '$' + t.costUSD.toFixed(4) : 'n/a',
    '| rate', t.rate, 'tok/s'
  )
}
const s = snap.session.fromCostState
if (s.available) {
  console.log(
    'session (cost): out', fmtTokens(s.usage.outputTokens),
    '| in', fmtTokens(s.usage.inputTokens),
    '| cache', fmtTokens(s.usage.cacheRead),
    '| total', fmtTokens(s.totalTokens),
    '| $' + Number(s.costUSD).toFixed(4)
  )
  for (const m of s.models) {
    console.log('  model:', m.model, '| out', fmtTokens(m.outputTokens), '| cost $' + Number(m.costUSD).toFixed(4))
  }
}
console.log('subagents     :', sub.files, 'files |', sub.calls, 'calls |', fmtTokens(sub.sessionTotalTokens), 'tokens')
console.log('context approx:', fmtTokens(snap.contextTokens), '| last call rate:', snap.lastCall?.rate, 'tok/s')
