// Native Windows/system sampler for Orca. This is a clean-room adapter using only
// Node's standard library: no Electron or ZCode app files are loaded.
const os = require('node:os')
const fs = require('node:fs')
const { execFile } = require('node:child_process')

function safeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function sample(previousTicks) {
  const cpus = os.cpus()
  let idle = 0
  let total = 0
  for (const cpu of cpus) {
    for (const [name, value] of Object.entries(cpu.times)) {
      total += value
      if (name === 'idle') idle += value
    }
  }
  let cpu = null
  if (previousTicks) {
    const dt = total - previousTicks.total
    const di = idle - previousTicks.idle
    if (dt > 0) cpu = Math.max(0, Math.min(100, ((dt - di) / dt) * 100))
  }
  const totalMem = os.totalmem()
  const freeMem = os.freemem()
  return {
    at: Date.now(),
    cpu: cpu == null ? null : Math.round(cpu * 10) / 10,
    cores: cpus.length,
    memory: {
      total: totalMem,
      used: totalMem - freeMem,
      free: freeMem,
      pct: totalMem ? Math.round(((totalMem - freeMem) / totalMem) * 1000) / 10 : null
    },
    uptime: os.uptime(),
    load: safeNumber(os.loadavg()[0]),
    ticks: { total, idle }
  }
}

function powerShell(query) {
  return new Promise((resolve) => {
    execFile(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
        "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; " + query],
      { timeout: 4500, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error) resolve({ error: String(error.message || error) })
        else {
          try {
            resolve(JSON.parse(stdout))
          } catch (parseError) {
            resolve({ error: String(parseError.message || parseError) })
          }
        }
      }
    )
  })
}

function createResourceSampler({ appRoots = ['Orca', 'Orca.exe'], historyMinutes = 15 } = {}) {
  let previousTicks = null
  let history = []
  let processes = []
  let lastProcessesAt = 0
  let timer = null
  let busy = false

  async function tick() {
    if (busy) return
    busy = true
    try {
      const current = sample(previousTicks)
      previousTicks = current.ticks
      if (Date.now() - lastProcessesAt >= 15000) {
        const quoted = appRoots.map((x) => "'" + x.replace(/'/g, "''") + "'").join(',')
        const result = await powerShell(
          `Get-Process | Where-Object { $_.Name -in @(${quoted}) } | ` +
          'ForEach-Object { [pscustomobject]@{ pid=$_.Id; name=$_.Name; cpuSeconds=$_.CPU; workingSet=$_.WorkingSet64 } } | ConvertTo-Json -Compress'
        )
        if (!result.error) {
          processes = (Array.isArray(result) ? result : [result]).map((p) => ({
            pid: p.pid,
            name: p.name,
            cpuSeconds: safeNumber(p.cpuSeconds),
            memoryBytes: safeNumber(p.workingSet)
          }))
          lastProcessesAt = Date.now()
        }
      }
      const memoryBytes = processes.reduce((n, p) => n + (p.memoryBytes || 0), 0)
      history.push({
        at: current.at,
        cpu: current.cpu,
        memoryPct: current.memory.pct,
        appMemoryBytes: memoryBytes,
        appProcesses: processes.length
      })
      history = history.filter((h) => h.at >= Date.now() - historyMinutes * 60000)
    } finally {
      busy = false
    }
  }

  function start() {
    if (timer) return
    tick()
    timer = setInterval(tick, 5000)
    timer.unref()
  }

  function stop() {
    if (timer) clearInterval(timer)
    timer = null
  }

  function view() {
    return {
      at: Date.now(),
      current: history.at(-1) ?? null,
      history,
      processes,
      processCount: processes.length,
      appMemoryBytes: processes.reduce((n, p) => n + (p.memoryBytes || 0), 0),
      caps: { cpu: true, memory: true, processTree: true, diskIo: false, gpu: false },
      disclaimer: 'CPU 为整机采样；应用内存为 Orca 进程树合计。Windows 普通 Node 不提供进程级网络/磁盘/GPU 归属，未显示假 0。'
    }
  }

  return { start, stop, view, tick }
}

module.exports = { createResourceSampler }
