// Local harness: runs the worker against a mock Orca API and the real transcript.
// Usage: SID=<claude-session-id> node scripts/mock-run.mjs
import activate, { deactivate } from '../src/worker.mjs'

const SID = process.env.SID || 'e1ec3dcc-6a01-4949-9b3d-1374d4a35c9d'
const updates = []
const handlers = {}

const orca = {
  api: '1.10',
  log: (m) => console.error('[worker]', m),
  host: {
    call: async (method, params) => {
      if (method === 'workspace.readContext') {
        return { workspaceId: 'w1', branch: 'main', displayName: 'test', terminals: [] }
      }
      if (method === 'agents.list') {
        return {
          agents: [
            {
              terminalId: 't1',
              title: 'test',
              agent: 'claude',
              state: 'working',
              stateStartedAt: Date.now() - 5000,
              sessionId: SID
            }
          ]
        }
      }
      if (method === 'agent.listSessions') {
        return {
          sessions: [
            {
              sessionId: SID,
              agent: 'claude',
              title: 'test',
              workspaceId: 'w1',
              hostId: 'h',
              branch: 'main',
              createdAt: null,
              updatedAt: Date.now(),
              messageCount: 1,
              totalTokens: 123456,
              running: true
            }
          ],
          truncated: false
        }
      }
      if (method === 'statusBar.update') {
        updates.push(params)
        return { ok: true }
      }
      throw new Error('unmocked host.call: ' + method)
    }
  },
  commands: {
    register: (id, fn) => {
      handlers[id] = fn
      return { dispose() {} }
    }
  },
  panels: {
    handle: (name, fn) => {
      handlers[name] = fn
      return { dispose() {} }
    },
    post: () => {}
  },
  storage: {
    get: async () => null,
    set: async () => {},
    delete: async () => {},
    keys: async () => [],
    onDidChange: () => ({ dispose() {} })
  },
  settings: { get: async () => ({}), set: async () => {}, onDidChange: () => ({ dispose() {} }) },
  secrets: { get: async () => null, set: async () => {}, delete: async () => {} }
}

activate(orca)

setTimeout(async () => {
  console.log('\n--- status bar updates (' + updates.length + ') ---')
  const seen = new Set()
  for (const u of updates) {
    const k = u.id + '|' + u.text
    if (seen.has(k)) continue
    seen.add(k)
    console.log(`  ${u.id.padEnd(8)} ${u.text}  [${u.tone}]`)
    console.log(`           tip: ${u.tooltip}`)
  }
  const snap = await handlers['snapshot']()
  console.log('\n--- panel snapshot ---')
  console.log('ok:', snap.ok, '| running:', snap.running, '| session:', snap.sessionId)
  if (snap.turn) {
    console.log(
      'turn:',
      snap.turn.phase,
      snap.turn.calls,
      'calls | out',
      snap.turn.usage.outputTokens,
      '| rate',
      snap.turn.rate,
      'tok/s | model',
      snap.turn.model
    )
  }
  console.log(
    'session cost:',
    snap.session.fromCostState.costUSD,
    '| output:',
    snap.session.fromCostState.usage?.outputTokens,
    '| official:',
    snap.official?.totalTokens
  )
  console.log('subagents:', snap.subagents)
  const report = await handlers['tokenUsage.report']()
  console.log('\n--- report command ---\n' + report)
  deactivate()
  process.exit(0)
}, 3500)
