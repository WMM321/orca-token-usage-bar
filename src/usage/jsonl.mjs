// Claude Code transcript reader for the Orca token-usage status bar.
// Read-only: never writes to the transcript or to Orca state.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

export const CLAUDE_PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects')

/** Parse an ISO string or epoch number into epoch milliseconds. */
export function toMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value > 1e15) return Math.round(value / 1000) // microseconds
    if (value > 1e12) return Math.round(value) // milliseconds
    if (value > 1e9) return Math.round(value * 1000) // seconds
    return Math.round(value)
  }
  if (typeof value === 'string') {
    const t = Date.parse(value)
    return Number.isNaN(t) ? null : t
  }
  return null
}

export function fmtTokens(n) {
  const v = Number(n) || 0
  if (Math.abs(v) >= 1e9) return (v / 1e9).toFixed(2) + 'B'
  if (Math.abs(v) >= 1e6) return (v / 1e6).toFixed(2) + 'M'
  if (Math.abs(v) >= 1e3) return (v / 1e3).toFixed(1) + 'k'
  return String(v)
}

export function fmtDuration(ms) {
  const s = Math.max(0, Math.round((Number(ms) || 0) / 1000))
  if (s < 60) return s + 's'
  const m = Math.floor(s / 60)
  if (m < 60) return m + 'm' + String(s % 60).padStart(2, '0') + 's'
  return Math.floor(m / 60) + 'h' + String(m % 60).padStart(2, '0') + 'm'
}

/** Incremental line reader that tolerates a partially-written last line. */
export class JsonlTail {
  constructor(file, startAtEnd = false) {
    this.file = file
    this.offset = 0
    this.partial = ''
    if (startAtEnd) {
      try {
        this.offset = fs.statSync(file).size
      } catch {
        /* ignore */
      }
    }
  }

  poll() {
    let st
    try {
      st = fs.statSync(this.file)
    } catch {
      return []
    }
    if (st.size < this.offset) {
      // Truncated/rotated: restart from the beginning.
      this.offset = 0
      this.partial = ''
    }
    if (st.size === this.offset) return []
    const len = st.size - this.offset
    const buf = Buffer.allocUnsafe(len)
    const fd = fs.openSync(this.file, 'r')
    try {
      fs.readSync(fd, buf, 0, len, this.offset)
    } finally {
      fs.closeSync(fd)
    }
    this.offset += len
    const text = this.partial + buf.toString('utf8')
    const lines = text.split('\n')
    this.partial = lines.pop() ?? ''
    const out = []
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        out.push(JSON.parse(trimmed))
      } catch {
        // Skip malformed lines (rare, e.g. a torn write).
      }
    }
    return out
  }
}

/** Find <sessionId>.jsonl across all Claude project directories (cached). */
const fileCache = new Map()
export function findSessionFile(sessionId) {
  if (fileCache.has(sessionId)) return fileCache.get(sessionId)
  let dirs = []
  try {
    dirs = fs.readdirSync(CLAUDE_PROJECTS_DIR, { withFileTypes: true })
  } catch {
    return null
  }
  let best = null
  for (const d of dirs) {
    if (!d.isDirectory()) continue
    const candidate = path.join(CLAUDE_PROJECTS_DIR, d.name, sessionId + '.jsonl')
    try {
      const st = fs.statSync(candidate)
      if (!best || st.mtimeMs > best.mtimeMs) best = { file: candidate, mtimeMs: st.mtimeMs }
    } catch {
      /* not here */
    }
  }
  const file = best?.file ?? null
  fileCache.set(sessionId, file)
  return file
}

/** Most recently modified top-level session transcript (used by the local probe). */
export function findLatestSessionFile() {
  let dirs = []
  try {
    dirs = fs.readdirSync(CLAUDE_PROJECTS_DIR, { withFileTypes: true })
  } catch {
    return null
  }
  let best = null
  for (const d of dirs) {
    if (!d.isDirectory()) continue
    const dir = path.join(CLAUDE_PROJECTS_DIR, d.name)
    let entries = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith('.jsonl')) continue
      const file = path.join(dir, e.name)
      try {
        const st = fs.statSync(file)
        if (!best || st.mtimeMs > best.mtimeMs) best = { file, mtimeMs: st.mtimeMs }
      } catch {
        /* ignore */
      }
    }
  }
  return best?.file ?? null
}

function emptyUsage() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheRead: 0,
    cacheCreation: 0,
    reasoningTokens: 0
  }
}

function addUsage(target, usage) {
  if (!usage) return target
  target.inputTokens += Number(usage.input_tokens) || 0
  target.outputTokens += Number(usage.output_tokens) || 0
  target.cacheRead += Number(usage.cache_read_input_tokens) || 0
  target.cacheCreation += Number(usage.cache_creation_input_tokens) || 0
  target.reasoningTokens += Number(usage.output_tokens_details?.thinking_tokens) || 0
  return target
}

function usageTotal(u) {
  return u.inputTokens + u.outputTokens + u.cacheRead + u.cacheCreation
}

/**
 * Aggregates one Claude session transcript (main file only).
 * Usage rows repeat once per content block; everything is deduped by message.id.
 */
export class SessionUsage {
  constructor(file) {
    this.file = file
    this.tail = new JsonlTail(file)
    this.seq = 0
    this.apiRequests = new Map() // requestId -> { id, ts, model, seq }
    this.messages = new Map() // message.id -> { id, ts, seq, usage, model, requestRef }
    this.prompts = [] // real user prompts only
    this.costStates = [] // ordered snapshots
    this.rowTypes = Object.create(null)
    this.lastEventTs = null
    this.cwd = null
    this.gitBranch = null
    this.compactions = 0
  }

  poll() {
    const rows = this.tail.poll()
    for (const row of rows) {
      this.seq += 1
      this.ingest(row, this.seq)
    }
    return rows.length
  }

  ingest(o, seq) {
    const type = o?.type
    if (type) this.rowTypes[type] = (this.rowTypes[type] || 0) + 1
    const rowTs = toMs(o?.timestamp)
    if (rowTs != null) this.lastEventTs = Math.max(this.lastEventTs ?? 0, rowTs)
    if (!this.cwd && typeof o?.cwd === 'string') this.cwd = o.cwd
    if (!this.gitBranch && typeof o?.gitBranch === 'string' && o.gitBranch) this.gitBranch = o.gitBranch
    if (o?.isCompactSummary === true || o?.type === 'compact-boundary') this.compactions += 1

    if (type === 'user' && o.promptId && o.isSidechain !== true) {
      const content = o.message?.content
      const isToolResult = Array.isArray(content) && content.some((c) => c?.type === 'tool_result')
      if (!isToolResult) {
        this.prompts.push({ seq, ts: toMs(o.timestamp), uuid: o.uuid, promptId: o.promptId })
      }
      return
    }

    if (type === 'api-request' && o.id) {
      const ts = toMs(o.timestamp)
      if (ts != null) {
        this.apiRequests.set(o.id, { id: o.id, ts, model: o.params?.model ?? null, seq })
      }
      return
    }

    if (type === 'assistant' && o.isSidechain !== true) {
      const message = o.message
      const id = message?.id
      const ts = toMs(o.timestamp)
      if (!id || !message?.usage || ts == null || message.model === '<synthetic>') return
      const prev = this.messages.get(id)
      this.messages.set(id, {
        id,
        ts: Math.max(prev?.ts ?? 0, ts),
        seq,
        usage: message.usage,
        model: message.model ?? prev?.model ?? null,
        requestRef: o.requestRef ?? prev?.requestRef ?? null
      })
      return
    }

    if (type === 'cost-state') {
      this.costStates.push({
        seq,
        ts: this.lastEventTs,
        totalCostUSD: Number(o.totalCostUSD) || 0,
        totalAPIDuration: Number(o.totalAPIDuration) || 0,
        startTime: o.startTime ?? null,
        modelUsage: o.modelUsage ?? {},
        hasUnknownModelCost: o.hasUnknownModelCost === true
      })
    }
  }

  /** Deduped main-session calls with request start/duration attached. */
  calls() {
    const out = []
    for (const m of this.messages.values()) {
      const req = m.requestRef ? this.apiRequests.get(m.requestRef) : null
      const start = req?.ts ?? null
      out.push({
        id: m.id,
        ts: m.ts,
        seq: m.seq,
        model: m.model ?? req?.model ?? null,
        requestRef: m.requestRef,
        usage: m.usage,
        start,
        durationMs: start != null ? Math.max(0, m.ts - start) : null
      })
    }
    out.sort((a, b) => a.ts - b.ts)
    return out
  }

  snapshot(now = Date.now()) {
    const calls = this.calls()
    const lastPrompt = this.prompts.at(-1) ?? null
    const lastCost = this.costStates.at(-1) ?? null
    const completedAfterPrompt = lastPrompt
      ? this.costStates.find((c) => c.seq > lastPrompt.seq)
      : null
    const running = Boolean(lastPrompt) && !completedAfterPrompt

    const turnCalls = lastPrompt ? calls.filter((c) => c.seq > lastPrompt.seq) : []
    const turn = this.summarizeCalls(turnCalls, lastPrompt?.ts ?? null, now, running)

    const lastCompleted = this.lastCompletedTurn(calls)

    const sessionFromCost = this.sessionFromCostStates()
    const sessionFromRows = this.sessionFromRows(calls)

    const lastCall = calls.at(-1) ?? null
    const contextTokens = lastCall
      ? (Number(lastCall.usage.input_tokens) || 0) +
        (Number(lastCall.usage.cache_read_input_tokens) || 0) +
        (Number(lastCall.usage.cache_creation_input_tokens) || 0) +
        (Number(lastCall.usage.output_tokens) || 0)
      : 0

    return {
      file: this.file,
      sessionId: path.basename(this.file).replace(/\.jsonl$/i, ''),
      now,
      rowTypes: { ...this.rowTypes },
      prompts: this.prompts.length,
      lastPrompt: lastPrompt ? { ts: lastPrompt.ts, agoMs: lastPrompt.ts != null ? now - lastPrompt.ts : null } : null,
      running,
      turn,
      lastCompletedTurn: lastCompleted,
      lastCall: lastCall
        ? {
            ts: lastCall.ts,
            agoMs: now - lastCall.ts,
            model: lastCall.model,
            outputTokens: Number(lastCall.usage.output_tokens) || 0,
            inputTokens: Number(lastCall.usage.input_tokens) || 0,
            cacheRead: Number(lastCall.usage.cache_read_input_tokens) || 0,
            cacheCreation: Number(lastCall.usage.cache_creation_input_tokens) || 0,
            durationMs: lastCall.durationMs,
            rate: this.rate(Number(lastCall.usage.output_tokens) || 0, lastCall.durationMs)
          }
        : null,
      session: {
        fromCostState: sessionFromCost,
        fromRows: sessionFromRows
      },
      contextTokens,
      costStates: this.costStates.length
    }
  }

  rate(outputTokens, durationMs) {
    if (!durationMs || durationMs <= 0) return null
    return Math.round((outputTokens / durationMs) * 1000 * 10) / 10
  }

  summarizeCalls(calls, startedAt, now, running) {
    const usage = emptyUsage()
    let apiMs = 0
    let firstTs = null
    let lastTs = null
    let model = null
    for (const c of calls) {
      addUsage(usage, c.usage)
      if (c.durationMs != null) apiMs += c.durationMs
      if (firstTs == null || c.ts < firstTs) firstTs = c.ts
      if (lastTs == null || c.ts > lastTs) lastTs = c.ts
      if (!model && c.model) model = c.model
    }
    const wallStart = startedAt ?? firstTs
    const wallEnd = running ? now : lastTs
    const wallMs = wallStart != null && wallEnd != null ? Math.max(0, wallEnd - wallStart) : null
    return {
      calls: calls.length,
      model,
      usage,
      totalTokens: usageTotal(usage),
      apiMs,
      wallMs,
      rate: this.rate(usage.outputTokens, apiMs),
      wallRate: this.rate(usage.outputTokens, wallMs),
      firstTs,
      lastTs
    }
  }

  lastCompletedTurn(calls) {
    if (this.prompts.length < 1) return null
    // The turn before the newest prompt.
    const prompt = this.prompts.length >= 2 ? this.prompts.at(-2) : null
    if (!prompt) return null
    const nextPrompt = this.prompts.at(-1)
    const turnCalls = calls.filter((c) => c.seq > prompt.seq && c.seq < nextPrompt.seq)
    const summary = this.summarizeCalls(turnCalls, prompt.ts, nextPrompt.ts, false)
    const after = this.costStates.find((c) => c.seq > prompt.seq)
    const before = [...this.costStates].reverse().find((c) => c.seq <= prompt.seq)
    summary.costUSD = after && before ? Math.max(0, after.totalCostUSD - before.totalCostUSD) : null
    summary.costUSDTotal = after?.totalCostUSD ?? null
    return summary
  }

  sessionFromCostStates() {
    const last = this.costStates.at(-1)
    if (!last) {
      return { available: false }
    }
    const usage = emptyUsage()
    const models = []
    for (const [model, m] of Object.entries(last.modelUsage || {})) {
      usage.inputTokens += Number(m.inputTokens) || 0
      usage.outputTokens += Number(m.outputTokens) || 0
      usage.cacheRead += Number(m.cacheReadInputTokens) || 0
      usage.cacheCreation += Number(m.cacheCreationInputTokens) || 0
      usage.reasoningTokens += Number(m.thinkingTokens) || 0
      models.push({ model, ...m })
    }
    return {
      available: true,
      usage,
      totalTokens: usageTotal(usage),
      costUSD: last.totalCostUSD,
      totalAPIDuration: last.totalAPIDuration,
      hasUnknownModelCost: last.hasUnknownModelCost,
      models,
      startTime: last.startTime
    }
  }

  sessionFromRows(calls) {
    const usage = emptyUsage()
    for (const c of calls) addUsage(usage, c.usage)
    return { usage, totalTokens: usageTotal(usage), calls: calls.length }
  }
}

/**
 * Aggregate every subagent transcript that belongs to the given session file.
 * Returns session-wide totals plus totals limited to `sinceTs`.
 */
export function scanSubagents(sessionFile, { sinceTs = 0 } = {}) {
  const base = sessionFile.replace(/\.jsonl$/i, '')
  const dir = path.join(base, 'subagents')
  const result = {
    dir,
    files: 0,
    calls: 0,
    turnCalls: 0,
    session: emptyUsage(),
    turn: emptyUsage()
  }
  let entries = []
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return result
  }
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.jsonl')) continue
    result.files += 1
    let text = ''
    try {
      text = fs.readFileSync(path.join(dir, e.name), 'utf8')
    } catch {
      continue
    }
    const seen = new Set()
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let o
      try {
        o = JSON.parse(trimmed)
      } catch {
        continue
      }
      if (o?.type !== 'assistant' || !o.message?.usage) continue
      const id = o.message.id
      if (!id || seen.has(id)) continue
      seen.add(id)
      result.calls += 1
      addUsage(result.session, o.message.usage)
      const ts = toMs(o.timestamp)
      if (ts != null && ts >= sinceTs) {
        result.turnCalls += 1
        addUsage(result.turn, o.message.usage)
      }
    }
  }
  result.sessionTotalTokens = usageTotal(result.session)
  result.turnTotalTokens = usageTotal(result.turn)
  return result
}
