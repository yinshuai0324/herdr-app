import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { createInterface } from 'node:readline'

// Ask the CLI that owns the login. No thread, turn or model request is created.
export function codexQuota() {
  return new Promise(resolve => {
    const path = [join(homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', process.env.PATH].join(delimiter)
    const child = spawn('codex', ['app-server'], {
      cwd: homedir(), env: { ...process.env, PATH: path }, stdio: ['pipe', 'pipe', 'ignore'],
    })
    const lines = createInterface({ input: child.stdout })
    let finished = false
    const finish = value => {
      if (finished) return
      finished = true
      clearTimeout(timeout)
      lines.close()
      child.stdin.destroy()
      child.kill('SIGKILL')
      resolve(value)
    }
    const timeout = setTimeout(() => finish(null), 10000)
    child.on('error', () => finish(null))
    child.on('exit', () => finish(null))
    child.stdin.on('error', () => finish(null))
    const send = message => child.stdin.write(JSON.stringify(message) + '\n')
    lines.on('line', line => {
      let msg
      try { msg = JSON.parse(line) } catch { return }
      if (msg.id === 1 && msg.result) {
        send({ method: 'initialized' })
        send({ id: 2, method: 'account/rateLimits/read' })
      } else if (msg.id === 2) {
        const result = msg.result
        const quota = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits
        if (!quota || (quota.limitId && quota.limitId !== 'codex')) return finish(null)
        const windows = {}
        for (const w of [quota.primary, quota.secondary]) {
          const key = w?.windowDurationMins === 10080 ? 'week' : w?.windowDurationMins === 300 ? 'fiveHour' : null
          if (key) windows[key] = { percent: w.usedPercent, resetsAt: w.resetsAt }
        }
        finish({ windows, observed: Math.floor(Date.now() / 1000) })
      } else if (msg.id === 1 && msg.error) finish(null)
    })
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'duodian_terminal', version: '1' } } })
  })
}

export function usageBadge(name, location, snapshot, now = Date.now() / 1000) {
  if (!snapshot || !Number.isFinite(snapshot.observed) || snapshot.observed > now + 60) return null
  const details = []
  for (const [key, label] of [['fiveHour', '5 小时'], ['week', '7 天']]) {
    const w = snapshot.windows?.[key]
    if (!w || !Number.isFinite(w.percent) || w.percent < 0 || w.percent > 100) continue
    if (Number.isFinite(w.resetsAt) ? w.resetsAt <= now : now - snapshot.observed > 300) continue
    const remaining = Number((100 - w.percent).toFixed(1))
    details.push(label + '剩余 ' + remaining + '%')
  }
  if (!details.length) return null
  const observed = new Date(snapshot.observed * 1000).toLocaleString('zh-CN', { hour12: false })
  return { provider: name.toLowerCase(), label: details.join(' '), title: location + ' · ' + name + '\n最近更新 ' + observed }
}
