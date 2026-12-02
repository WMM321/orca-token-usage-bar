// Orca's read-only session database: authoritative context breakdown and turn health.
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const ORCA_DB_PATH = path.join(os.homedir(), 'AppData', 'Roaming', 'orca', 'agent-session-domain.db')

let database = null
let databaseError = null

function openDatabase() {
  if (database || databaseError) return database
  try {
    database = new DatabaseSync(ORCA_DB_PATH, { readOnly: true })
    database.exec('PRAGMA busy_timeout = 300')
  } catch (error) {
    databaseError = String(error?.message || error)
  }
  return database
}

function parse(json) {
  if (!json) return null
  try {
    return JSON.parse(json)
  } catch {
    return null
  }
}

/** Exact Orca session for a native Claude Code session id, plus its current turn. */
export function readOrcaContext(nativeSessionId) {
  const db = openDatabase()
  if (!db) return { available: false, reason: databaseError }
  try {
    const records = db.prepare('SELECT session_id, adopted_native_id, record_json FROM agent_session_records').all()
    let record = records.find((r) => r.adopted_native_id === nativeSessionId)
    if (!record) {
      record = records.find((r) => {
        const chain = parse(r.record_json)?.providerHandleChain
        const last = Array.isArray(chain) ? chain.at(-1)?.handle?.sessionId : null
        return last === nativeSessionId
      })
    }
    if (!record) record = records.find((r) => r.session_id === nativeSessionId)
    if (!record) return { available: false, reason: 'session-not-found' }
    const meta = parse(record.record_json) ?? {}
    const rows = db.prepare(
      `SELECT item_id, kind, message_role, turn_item_id, turn_id, payload_json, turn_completed_at, subagent_row
       FROM journal_items WHERE session_id = ? ORDER BY rowid DESC LIMIT 2000`
    ).all(record.session_id)
    const mainRows = rows.filter((r) => !r.subagent_row)

    const turn = mainRows.find((r) => r.kind === 'turn' && parse(r.payload_json)?.body?.contextUsage)
    const body = turn ? parse(turn.payload_json)?.body : null
    const usage = body?.contextUsage?.used
    const categories = (usage?.categories || []).filter((c) => c.deferred !== true)
    const messages = []
    const tools = []
    for (const row of mainRows) {
      const payload = parse(row.payload_json)
      const item = payload?.body ?? payload
      if (row.kind === 'message' && row.message_role && !row.subagent_row) {
        const blocks = Array.isArray(item?.blocks) ? item.blocks : []
        // Reasoning rows are thinking, never visible prose: record sizes only, never text.
        const isReasoning = row.message_role === 'reasoning'
        let text = ''
        let thinkingChars = 0
        if (isReasoning) {
          for (const block of blocks) {
            const raw = block?.text ?? block?.thinking ?? block?.reasoning ?? ''
            if (typeof raw === 'string') thinkingChars += raw.length
          }
        } else {
          for (const block of blocks) {
            const raw = block?.text ?? ''
            if (typeof raw === 'string' && raw && block?.type !== 'thinking') text += (text ? ' ' : '') + raw
          }
        }
        messages.push({
          ts: item?.createdAt ?? item?.timestamp ?? null,
          role: row.message_role,
          blocks: blocks.length,
          chars: isReasoning ? 0 : text.length,
          thinkingChars,
          preview: isReasoning ? '' : text.slice(0, 180),
          turnItemId: row.turn_item_id
        })
      }
      if (row.kind === 'tool-call') {
        tools.push({
          ts: item?.startedAt ?? item?.createdAt ?? null,
          name: item?.name ?? null,
          state: item?.state ?? null,
          callId: item?.callId ?? null
        })
      }
    }

    return {
      available: true,
      sessionId: record.session_id,
      title: meta.conversationName ?? null,
      model: meta.options?.model ?? usage?.model ?? null,
      workspaceId: meta.location?.workspaceId ?? null,
      permissionMode: meta.permissionMode ?? null,
      context: usage
        ? {
            usedTokens: Number(usage.usedTokens) || 0,
            windowTokens: Number(usage.windowTokens) || 0,
            percentage: Number(usage.percentage) || 0,
            autoCompactAtTokens: Number(usage.autoCompactAtTokens) || 0,
            capturedAt: usage.capturedAt ?? null,
            kind: usage.kind ?? null,
            categories
          }
        : null,
      currentTurn: body
        ? {
            turnId: body.turnId ?? null,
            state: body.state ?? null,
            outcome: body.outcome ?? null,
            startedAt: body.startedAt ?? null,
            completedAt: body.completedAt ?? null,
            durationMs: body.durationMs ?? null
          }
        : null,
      messages: messages.reverse().slice(-50),
      tools: tools.reverse().slice(0, 50)
    }
  } catch (error) {
    return { available: false, reason: String(error?.message || error) }
  }
}

/** Turn lifecycle and context history for the cross-session insights view. */
export function readInsights({ days = 7 } = {}) {
  const db = openDatabase()
  if (!db) return { available: false, reason: databaseError, sessions: [], daily: [] }
  const since = Date.now() - days * 86400_000
  try {
    const rows = db.prepare(
      `SELECT session_id, payload_json FROM journal_items
       WHERE kind = 'turn' AND turn_completed_at >= ? ORDER BY turn_completed_at DESC LIMIT 3000`
    ).all(since)
    const bySession = new Map()
    const byDay = new Map()
    let completed = 0
    let failed = 0
    let withContext = 0
    let compactions = 0
    for (const row of rows) {
      const turn = parse(row.payload_json)?.body
      if (!turn) continue
      const sid = row.session_id
      const bucket = bySession.get(sid) ?? {
        sessionId: sid,
        turns: 0,
        failed: 0,
        output: 0,
        contextTokens: 0,
        lastActivity: 0,
        title: null
      }
      bucket.turns += 1
      bucket.lastActivity = Math.max(bucket.lastActivity, Number(turn.completedAt) || 0)
      if (turn.outcome && turn.outcome !== 'success') {
        bucket.failed += 1
        failed += 1
      } else {
        completed += 1
      }
      const ctx = turn.contextUsage?.used
      if (ctx) {
        bucket.contextTokens = Math.max(bucket.contextTokens, Number(ctx.usedTokens) || 0)
        bucket.model = ctx.model ?? bucket.model ?? null
        withContext += 1
      }
      const categories = ctx?.categories ?? []
      compactions += categories.filter((c) => /compact/i.test(String(c.name))).length
      const day = new Date(Number(turn.completedAt) || Date.now()).toISOString().slice(0, 10)
      const d = byDay.get(day) ?? { day, turns: 0, failed: 0 }
      d.turns += 1
      if (turn.outcome && turn.outcome !== 'success') d.failed += 1
      byDay.set(day, d)
      bySession.set(sid, bucket)
    }
    const sessions = [...bySession.values()].sort((a, b) => b.lastActivity - a.lastActivity)
    return {
      available: true,
      days,
      since,
      completed,
      failed,
      withContext,
      compactions,
      daily: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)),
      sessions: sessions.slice(0, 50)
    }
  } catch (error) {
    return { available: false, reason: String(error?.message || error), sessions: [], daily: [] }
  }
}

export function closeOrcaDb() {
  try {
    database?.close()
  } catch {
    /* best effort */
  }
  database = null
}
