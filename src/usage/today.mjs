// "Today" aggregation helpers. Cost is taken from Claude Code's cost-state snapshots:
// today's cost = latest session total - latest snapshot before local midnight.
import fs from 'node:fs'
import { SessionUsage, findSessionFile } from './jsonl.mjs'

export function startOfToday(now = Date.now()) {
  const d = new Date(now)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/** Cost accrued since local midnight for one SessionUsage instance (null when unknown). */
export function costSinceMidnight(usage, midnight) {
  const states = usage?.costStates ?? []
  if (!states.length) return null
  const last = states.at(-1)
  if (last.ts == null) return null
  if (last.ts < midnight) return 0
  let base = 0
  for (const s of states) {
    if (s.ts != null && s.ts < midnight) base = Number(s.totalCostUSD) || 0
  }
  return Math.max(0, (Number(last.totalCostUSD) || 0) - base)
}

const cache = new Map()

/** Cost since midnight for a session id, cached until its transcript changes. */
export function todayCostForSession(sessionId, midnight) {
  const file = findSessionFile(sessionId)
  if (!file) return null
  let st
  try {
    st = fs.statSync(file)
  } catch {
    return null
  }
  const hit = cache.get(sessionId)
  if (
    hit &&
    hit.file === file &&
    hit.size === st.size &&
    hit.mtimeMs === st.mtimeMs &&
    hit.midnight === midnight
  ) {
    return hit.cost
  }
  const usage = new SessionUsage(file)
  usage.poll()
  const cost = costSinceMidnight(usage, midnight)
  cache.set(sessionId, { file, size: st.size, mtimeMs: st.mtimeMs, midnight, cost })
  return cost
}
