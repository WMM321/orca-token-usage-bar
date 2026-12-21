// Orca trusted-worker entry for the token usage status bar.
// Read-only with respect to Claude/Orca data: it only tails transcripts and updates
// status bar items through the Orca host API.
import {
  SessionUsage,
  findSessionFile,
  scanSubagents,
  fmtTokens,
  fmtDuration
} from './usage/jsonl.mjs'
import { costSinceMidnight, todayCostForSession, startOfToday } from './usage/today.mjs'
import { readOrcaContext, readInsights, closeOrcaDb } from './usage/context.mjs'
import { txt, pickLang } from './usage/i18n.mjs'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { createResourceSampler } = require('./usage/sysmon.cjs')
const resources = createResourceSampler({ appRoots: ['Orca', 'Orca.exe'] })

const POLL_MS = 1000
const RESOLVE_MS = 5000
const HISTORY_MS = 30000

let orca = null
let timer = null
let current = null // { sessionId, file, usage: SessionUsage }
let lastResolve = 0
let lastHistory = 0
let history = null
let busy = false
let staleWorker = false
let panelSub = null
let panelInsights = null
let panelResources = null
let panelContext = null
let panelLang = null
let lastWorkspace = null
let lastBranch = null
let todayCache = null
let lastContextAt = 0
let contextCache = null
let insightsCache = null
let lastInsightsAt = 0
let lastError = null
let lang = 'zh' // 'zh' | 'en'; follows Orca's UI language via the panel's setLang request
const lastSent = new Map()
let subCache = { key: '', at: 0, value: null }

const L = (zh, en) => txt(lang, zh, en)

/** Coerce a value into JSON-safe data for the panel bridge: BigInt → Number, drop
 *  functions/symbols, and turn non-finite numbers into null. The Orca host bridge rejects
 *  any non-JSON value outright, so normalize defensively (host totals can be BigInt). */
function sanitizeJson(value, seen = new WeakSet()) {
  const t = typeof value
  if (value === null || t === 'string' || t === 'boolean') return value
  if (t === 'number') return Number.isFinite(value) ? value : null
  if (t === 'bigint') return Number(value)
  if (t === 'undefined' || t === 'function' || t === 'symbol') return undefined
  if (t === 'object') {
    if (seen.has(value)) return undefined
    seen.add(value)
    if (Array.isArray(value)) return value.map((v) => {
      const s = sanitizeJson(v, seen)
      return s === undefined ? null : s
    })
    const out = {}
    for (const key of Object.keys(value)) {
      const s = sanitizeJson(value[key], seen)
      if (s !== undefined) out[key] = s
    }
    return out
  }
  return undefined
}

function subagentsFor(file, sinceTs) {
  const key = file + '|' + sinceTs
  const now = Date.now()
  if (subCache.key === key && now - subCache.at < 5000) return subCache.value
  const value = scanSubagents(file, { sinceTs })
  subCache = { key, at: now, value }
  return value
}

function isConsentError(error) {
  return /not enabled with current consent/i.test(String(error?.message || error))
}

/** A superseded worker keeps running after reload; every host call then fails with
 *  the same consent error. Stop all host traffic instead of looping forever. */
function stopAsSuperseded() {
  if (staleWorker) return
  staleWorker = true
  if (timer) clearInterval(timer)
  timer = null
  try {
    resources.stop()
  } catch {
    /* ignore */
  }
  try {
    orca?.log('worker superseded by a newer reload; stopping host calls')
  } catch {
    /* ignore */
  }
}

function log(message) {
  if (staleWorker) return
  try {
    orca?.log(String(message))
  } catch {
    /* logging must never break the poll loop */
  }
}

async function call(method, params) {
  if (staleWorker) throw new Error('worker superseded')
  try {
    return await orca.host.call(method, params)
  } catch (error) {
    if (isConsentError(error)) stopAsSuperseded()
    throw error
  }
}

/** Pick the active Claude session: focused workspace first, status-ranked. */
async function resolveSessionId() {
  try {
    const ctx = await call('workspace.readContext', undefined)
    lastWorkspace = ctx?.displayName ?? null
    lastBranch = ctx?.branch ?? null
    const params = ctx?.workspaceId ? { workspaceId: ctx.workspaceId } : undefined
    const { agents } = await call('agents.list', params)
    const withSid = (agents || []).filter((a) => a?.sessionId)
    if (withSid.length) {
      const rank = { working: 0, blocked: 1, waiting: 2, done: 3 }
      withSid.sort(
        (a, b) =>
          (rank[a.state] ?? 9) - (rank[b.state] ?? 9) ||
          (b.stateStartedAt || 0) - (a.stateStartedAt || 0)
      )
      return withSid[0].sessionId
    }
  } catch (error) {
    log('agents.list failed: ' + error)
  }
  try {
    const res = await call('agent.listSessions', { limit: 50 })
    const running = (res?.sessions || [])
      .filter((s) => s.running)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    if (running.length) return running[0].sessionId
  } catch (error) {
    log('agent.listSessions failed: ' + error)
  }
  return null
}

async function ensureSession(force = false) {
  const now = Date.now()
  if (!force && current && now - lastResolve < RESOLVE_MS) return
  lastResolve = now
  const sessionId = await resolveSessionId()
  if (!sessionId) {
    current = null
    return
  }
  if (current?.sessionId === sessionId) return
  const file = findSessionFile(sessionId)
  if (!file) {
    // Session just started and the transcript is not on disk yet; retry next tick.
    log('transcript not found yet for ' + sessionId)
    return
  }
  current = { sessionId, file, usage: new SessionUsage(file) }
  current.usage.poll()
  contextCache = null
  lastContextAt = 0
  lastSent.clear()
  log('tracking session ' + sessionId)
}

function todaySummary() {
  return todayCache
}

function turnView(snap) {
  if (snap.running) return { ...snap.turn, phase: 'running' }
  const completed = snap.lastCompletedTurn
  if (completed?.calls) return { ...completed, phase: 'completed' }
  if (snap.turn?.calls) return { ...snap.turn, phase: 'completed' }
  return null
}

function buildItems(snap) {
  const view = turnView(snap)
  const out = view?.usage?.outputTokens ?? 0
  const rate = view?.rate
  const turnText =
    view && view.calls > 0
      ? rate != null && rate > 0
        ? `⚡ ${rate} t/s · ${fmtTokens(out)} out`
        : `⚡ ${view.phase === 'running' ? L('生成中', 'generating') : '—'} · ${fmtTokens(out)} out`
      : '⚡ —'

  const turnTip = view
    ? [
        view.phase === 'running' ? L('本轮（进行中）', 'This turn (running)') : L('本轮（上一轮）', 'This turn (last)'),
        L(`${view.calls} 次 API`, `${view.calls} API calls`),
        L(`输出 ${fmtTokens(view.usage.outputTokens)}`, `Output ${fmtTokens(view.usage.outputTokens)}`),
        L(`输入 ${fmtTokens(view.usage.inputTokens)}`, `Input ${fmtTokens(view.usage.inputTokens)}`),
        L(
          `缓存 ${fmtTokens(view.usage.cacheRead + view.usage.cacheCreation)}`,
          `Cache ${fmtTokens(view.usage.cacheRead + view.usage.cacheCreation)}`
        ),
        `API ${fmtDuration(view.apiMs)}`,
        view.wallMs != null ? L(`墙钟 ${fmtDuration(view.wallMs)}`, `Wall ${fmtDuration(view.wallMs)}`) : null,
        view.model ? L(`模型 ${view.model}`, `Model ${view.model}`) : null
      ]
        .filter(Boolean)
        .join(' · ')
    : L('尚无数据', 'No data yet')

  const cost = snap.session.fromCostState
  const rows = snap.session.fromRows
  const sessText = cost.available
    ? `Σ ${fmtTokens(cost.usage.outputTokens)} out · $${Number(cost.costUSD).toFixed(2)}`
    : `Σ ${fmtTokens(rows.usage.outputTokens)} out`
  const today = todaySummary()
  const sessTip = cost.available
    ? [
        L(`输出 ${fmtTokens(cost.usage.outputTokens)}`, `Output ${fmtTokens(cost.usage.outputTokens)}`),
        L(`输入 ${fmtTokens(cost.usage.inputTokens)}`, `Input ${fmtTokens(cost.usage.inputTokens)}`),
        L(`缓存 ${fmtTokens(cost.usage.cacheRead)}`, `Cache ${fmtTokens(cost.usage.cacheRead)}`),
        L(`成本 $${Number(cost.costUSD).toFixed(4)}`, `Cost $${Number(cost.costUSD).toFixed(4)}`),
        cost.models?.[0]?.model ? L(`模型 ${cost.models[0].model}`, `Model ${cost.models[0].model}`) : null,
        `API ${fmtDuration(cost.totalAPIDuration)}`,
        today
          ? L(
              `今日 ${today.sessions} 会话 · ${fmtTokens(today.totalTokens)}`,
              `Today ${today.sessions} sessions · ${fmtTokens(today.totalTokens)}`
            ) + (today.costUSD != null ? ` · $${Number(today.costUSD).toFixed(2)}` : '')
          : null
      ]
        .filter(Boolean)
        .join(' · ')
    : L(
        `输出 ${fmtTokens(rows.usage.outputTokens)} · ${rows.calls} 次 API`,
        `Output ${fmtTokens(rows.usage.outputTokens)} · ${rows.calls} API calls`
      )

  const ctxText = contextCache?.context
    ? `ctx ${Math.round(contextCache.context.percentage)}%`
    : `ctx ${fmtTokens(snap.contextTokens)}`
  const lc = snap.lastCall
  const ctxTip = contextCache?.context
    ? L(
        `Orca 上下文容量 ${Math.round(contextCache.context.percentage)}% · ${fmtTokens(contextCache.context.usedTokens)} / ${fmtTokens(contextCache.context.windowTokens)} · ${contextCache.context.categories.length} 类组成`,
        `Orca context ${Math.round(contextCache.context.percentage)}% · ${fmtTokens(contextCache.context.usedTokens)} / ${fmtTokens(contextCache.context.windowTokens)} · ${contextCache.context.categories.length} categories`
      )
    : lc
      ? L(
          `最近一次请求：输入 ${fmtTokens(lc.inputTokens)} · 缓存读 ${fmtTokens(lc.cacheRead)} · 缓存写 ${fmtTokens(lc.cacheCreation)} · 输出 ${fmtTokens(lc.outputTokens)} · ${lc.rate ?? '—'} tok/s`,
          `Last request: input ${fmtTokens(lc.inputTokens)} · cache read ${fmtTokens(lc.cacheRead)} · cache write ${fmtTokens(lc.cacheCreation)} · output ${fmtTokens(lc.outputTokens)} · ${lc.rate ?? '—'} tok/s`
        )
      : L('尚无上下文数据', 'No context data yet')

  return [
    { id: 'turn', text: turnText, tooltip: turnTip, tone: view?.phase === 'running' ? 'accent' : 'neutral' },
    { id: 'session', text: sessText, tooltip: sessTip, tone: 'neutral' },
    { id: 'context', text: ctxText, tooltip: ctxTip, tone: contextCache?.context?.percentage >= 80 ? 'warning' : 'neutral' }
  ]
}

async function sendItem(item) {
  if (staleWorker) return
  const key = item.text + '|' + item.tooltip + '|' + item.tone
  if (lastSent.get(item.id) === key) return
  lastSent.set(item.id, key)
  try {
    await call('statusBar.update', {
      id: item.id,
      text: item.text,
      tooltip: item.tooltip,
      tone: item.tone
    })
  } catch (error) {
    lastSent.delete(item.id)
    if (isConsentError(error)) return
    log('statusBar.update failed: ' + String(error?.message || error))
  }
}

async function render(snap) {
  const items = buildItems(snap)
  for (const item of items) await sendItem(item)
}

async function refreshHistory() {
  try {
    history = await call('agent.listSessions', { limit: 200 })
    const midnight = startOfToday()
    const sessions = (history.sessions || []).filter((s) => (s.updatedAt || 0) >= midnight)
    let totalTokens = 0
    let cost = 0
    let anyCost = false
    let covered = 0
    for (const s of sessions) {
      totalTokens += Number(s.totalTokens) || 0
      const c =
        current && s.sessionId === current.sessionId
          ? costSinceMidnight(current.usage, midnight)
          : todayCostForSession(s.sessionId, midnight)
      if (c != null) {
        cost += c
        anyCost = true
        covered += 1
      }
    }
    todayCache = {
      sessions: sessions.length,
      totalTokens,
      costUSD: anyCost ? cost : null,
      costCovered: covered,
      costPartial: anyCost && covered < sessions.length
    }
  } catch (error) {
    log('history refresh failed: ' + error)
  }
}

async function tick(force = false) {
  if (busy || staleWorker) return
  busy = true
  try {
    await ensureSession(force)
    if (!current) {
      await render({
        running: false,
        turn: null,
        lastCompletedTurn: null,
        lastCall: null,
        contextTokens: 0,
        session: { fromCostState: { available: false }, fromRows: { usage: { outputTokens: 0 }, calls: 0 } }
      })
      return
    }
    current.usage.poll()
    if (force || Date.now() - lastHistory > HISTORY_MS) {
      lastHistory = Date.now()
      await refreshHistory()
    }
    const snap = current.usage.snapshot(Date.now())
    if (!contextCache || Date.now() - lastContextAt > 3000) {
      contextCache = readOrcaContext(current.sessionId)
      lastContextAt = Date.now()
    }
    // If the cost-state has not landed yet, fall back to Orca's official session total.
    if (!snap.session.fromCostState.available && history) {
      const row = history.sessions?.find((s) => s.sessionId === current.sessionId)
      if (row) snap.official = { totalTokens: row.totalTokens, updatedAt: row.updatedAt, running: row.running }
    }
    await render(snap)
  } catch (error) {
    lastError = String(error?.message || error)
    log('tick failed: ' + error)
  } finally {
    busy = false
  }
}

function panelSnapshot() {
  if (!current) return { ok: false, reason: 'no-session', now: Date.now(), error: lastError }
  const snap = current.usage.snapshot(Date.now())
  const turn = turnView(snap)
  const sub = subagentsFor(current.file, snap.lastPrompt?.ts ?? 0)
  const officialRow = history?.sessions?.find((s) => s.sessionId === current.sessionId) || null
  if (!contextCache || Date.now() - lastContextAt > 3000) {
    contextCache = readOrcaContext(current.sessionId)
    lastContextAt = Date.now()
  }
  const out = {
    ok: true,
    now: Date.now(),
    sessionId: current.sessionId,
    running: snap.running,
    contextInfo: contextCache,
    error: lastError,
    turn: turn
      ? {
          phase: turn.phase,
          calls: turn.calls,
          usage: turn.usage,
          apiMs: turn.apiMs,
          wallMs: turn.wallMs,
          rate: turn.rate,
          wallRate: turn.wallRate,
          model: turn.model
        }
      : null,
    session: { fromCostState: snap.session.fromCostState, fromRows: snap.session.fromRows },
    lastCall: snap.lastCall,
    contextTokens: snap.contextTokens,
    official: officialRow
      ? { totalTokens: officialRow.totalTokens, updatedAt: officialRow.updatedAt, running: officialRow.running }
      : null,
    today: todaySummary(),
    workspace: {
      name: lastWorkspace && lastWorkspace !== '~' ? lastWorkspace : '（会话目录）',
      branch: lastBranch || current.usage.gitBranch,
      cwd: current.usage.cwd
    },
    compactions: current.usage.compactions,
    lastCompletedCost: snap.lastCompletedTurn?.costUSD ?? null,
    subagents: {
      files: sub.files,
      calls: sub.calls,
      sessionTotalTokens: sub.sessionTotalTokens,
      turnTotalTokens: sub.turnTotalTokens
    },
    prompts: snap.prompts
  }
  return sanitizeJson(out)
}

function report() {
  if (!current) return L('Token Usage: 未找到活动的 Claude 会话。', 'Token Usage: no active Claude session found.')
  const snap = current.usage.snapshot(Date.now())
  const sub = subagentsFor(current.file, snap.lastPrompt?.ts ?? 0)
  const lines = []
  lines.push(`Token Usage — session ${current.sessionId}`)
  const cost = snap.session.fromCostState
  if (cost.available) {
    lines.push(
      L(
        `会话: 输出 ${fmtTokens(cost.usage.outputTokens)} · 输入 ${fmtTokens(cost.usage.inputTokens)} · 缓存 ${fmtTokens(cost.usage.cacheRead)} · 成本 $${Number(cost.costUSD).toFixed(4)}`,
        `Session: output ${fmtTokens(cost.usage.outputTokens)} · input ${fmtTokens(cost.usage.inputTokens)} · cache ${fmtTokens(cost.usage.cacheRead)} · cost $${Number(cost.costUSD).toFixed(4)}`
      )
    )
    for (const m of cost.models || []) {
      lines.push(`  ${m.model}: ${L('输出', 'output')} ${fmtTokens(m.outputTokens)} · $${Number(m.costUSD).toFixed(4)}`)
    }
  }
  const view = turnView(snap)
  if (view && view.calls) {
    const head = snap.running ? L('本轮（进行中）', 'This turn (running)') : L('上一轮', 'Last turn')
    lines.push(
      L(
        `${head}: ${view.calls} 次 API · 输出 ${fmtTokens(view.usage.outputTokens)} · ${view.rate ?? '—'} tok/s（API 时间） · 墙钟 ${view.wallRate ?? '—'} tok/s`,
        `${head}: ${view.calls} API calls · output ${fmtTokens(view.usage.outputTokens)} · ${view.rate ?? '—'} tok/s (API time) · wall ${view.wallRate ?? '—'} tok/s`
      )
    )
  }
  if (sub.files) {
    lines.push(
      L(
        `子代理: ${sub.files} 个文件 · ${sub.calls} 次调用 · 会话累计 ${fmtTokens(sub.sessionTotalTokens)} tokens`,
        `Subagents: ${sub.files} files · ${sub.calls} calls · session total ${fmtTokens(sub.sessionTotalTokens)} tokens`
      )
    )
  }
  lines.push(L(`上下文约 ${fmtTokens(snap.contextTokens)} tokens`, `Context ~${fmtTokens(snap.contextTokens)} tokens`))
  return lines.join('\n')
}

export default function activate(api) {
  orca = api
  resources.start()
  log('token usage worker activated (host api ' + JSON.stringify(api.api) + ')')
  tick(true).catch((error) => log('initial tick failed: ' + error))
  timer = setInterval(() => {
    tick().catch((error) => log('tick failed: ' + error))
  }, POLL_MS)
  orca.commands.register('tokenUsage.refresh', async () => {
    await tick(true)
    return 'Token usage refreshed'
  })
  orca.commands.register('tokenUsage.report', async () => report())
  panelSub = orca.panels.handle('snapshot', () => panelSnapshot())
  panelLang = orca.panels.handle('setLang', (input) => {
    const next = pickLang(input?.lang)
    if (next !== lang) {
      lang = next
      lastSent.clear()
      tick(true).catch((error) => log('lang refresh failed: ' + error))
    }
    return { ok: true, lang }
  })
  panelResources = orca.panels.handle('resources', () => sanitizeJson(resources.view()))
  panelContext = orca.panels.handle('context', () => sanitizeJson(current ? readOrcaContext(current.sessionId) : { available: false }))
  panelInsights = orca.panels.handle('insights', () => {
    if (!insightsCache || Date.now() - lastInsightsAt > 15000) {
      insightsCache = readInsights({ days: 7 })
      lastInsightsAt = Date.now()
    }
    return sanitizeJson(insightsCache)
  })
}

export function deactivate() {
  if (timer) clearInterval(timer)
  timer = null
  try {
    panelSub?.dispose()
    panelInsights?.dispose()
    panelResources?.dispose()
    panelContext?.dispose()
    panelLang?.dispose()
  } catch {
    /* ignore */
  }
  panelSub = null
  panelInsights = null
  panelResources = null
  panelContext = null
  panelLang = null
  resources.stop()
  closeOrcaDb()
}
