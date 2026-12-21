// Generates standalone previews of panel/index.html with a mock Orca frame API.
// Run: node scripts/make-preview.mjs   → scripts/.preview/panel-{dark,light}.html
import fs from 'node:fs'

const snapshot = {
  ok: true,
  now: Date.now(),
  sessionId: 'e1ec3dcc-6a01-4949-9b3d-1374d4a35c9d',
  running: true,
  turn: {
    phase: 'running',
    calls: 6,
    usage: { inputTokens: 613400, outputTokens: 24100, cacheRead: 1260000, cacheCreation: 0, reasoningTokens: 0 },
    apiMs: 214000,
    wallMs: 250000,
    rate: 112.8,
    wallRate: 101.1,
    model: 'deepseek-v4.1-flash[1m]'
  },
  session: {
    fromCostState: {
      available: true,
      usage: { inputTokens: 1383376, outputTokens: 257965, cacheRead: 29589248, cacheCreation: 0, reasoningTokens: 0 },
      totalTokens: 31230589,
      costUSD: 28.160629,
      totalAPIDuration: 2614655,
      hasUnknownModelCost: true,
      models: [{ model: 'deepseek-v4.1-flash[1m]', outputTokens: 257965, costUSD: 28.160629 }]
    },
    fromRows: { usage: { outputTokens: 192298 }, calls: 59 }
  },
  lastCall: {
    inputTokens: 2700,
    cacheRead: 371100,
    cacheCreation: 0,
    outputTokens: 158,
    rate: 56.4
  },
  contextTokens: 373900,
  official: { totalTokens: 31230589, updatedAt: Date.now(), running: true },
  subagents: { files: 3, calls: 189, sessionTotalTokens: 30050137, turnTotalTokens: 4104569 },
  prompts: 12
}

const src = fs.readFileSync('panel/index.html', 'utf8')
fs.mkdirSync('scripts/.preview', { recursive: true })

const variants = [
  { name: 'dark', theme: 'dark', locale: 'zh-CN' },
  { name: 'light', theme: 'light', locale: 'zh-CN' },
  { name: 'dark-en', theme: 'dark', locale: 'en-US' },
  { name: 'light-en', theme: 'light', locale: 'en-US' }
]

for (const { name, theme, locale } of variants) {
  const inject = `<script>
document.documentElement.classList.add(${JSON.stringify(theme)});
window.orca = {
  locale: ${JSON.stringify(locale)},
  plugin: {
    request: async (n) => (n === 'setLang' ? { ok: true } : (${JSON.stringify(snapshot)})),
    on: () => ({ dispose() {} })
  },
  storage: {
    get: async () => ({ theme: 'auto', compact: true, showModel: true, showOfficial: true }),
    set: async () => {},
    delete: async () => {},
    keys: async () => [],
    onDidChange: () => ({ dispose() {} })
  },
  settings: { get: async () => ({}), set: async () => {}, onDidChange: () => ({ dispose() {} }) },
  secrets: { get: async () => null, set: async () => {}, delete: async () => {} },
  host: { call: async () => null },
  on: () => ({ dispose() {} })
};
</script>`
  const out = src.replace('<head>', '<head>' + inject)
  fs.writeFileSync(`scripts/.preview/panel-${name}.html`, out)
  console.log('wrote scripts/.preview/panel-' + name + '.html')
}
