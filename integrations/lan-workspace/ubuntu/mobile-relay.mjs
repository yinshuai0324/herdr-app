import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { hostname } from 'node:os'
import net from 'node:net'
import { basename, dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const sha = data => createHash('sha256').update(data).digest()
const rpc = (method, params) => Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: '1', method, params }))
const frame = (channel, kind, body) => {
  const head = Buffer.alloc(9)
  head.writeUInt32LE(channel); head[4] = kind; head.writeUInt32LE(body.length, 5)
  return Buffer.concat([head, body])
}
function result(body) {
  const reply = JSON.parse(body)
  if (!reply.result || reply.error) throw Error('hc request failed')
  return reply.result
}

class Core {
  constructor(path) {
    this.socket = net.connect(path)
    this.iterator = this.socket[Symbol.asyncIterator]()
    this.pending = Buffer.alloc(0)
    this.socket.on('error', () => {})
    this.socket.setTimeout(5000, () => this.socket.destroy())
  }
  async more() {
    const chunk = await this.iterator.next()
    if (chunk.done) throw Error('core closed')
    this.pending = Buffer.concat([this.pending, chunk.value])
  }
  async line(method, params) {
    this.socket.write(Buffer.concat([rpc(method, params), Buffer.from('\n')]))
    while (!this.pending.includes(10)) {
      if (this.pending.length > 8 * 1024 * 1024) throw Error('core reply too large')
      await this.more()
    }
    const end = this.pending.indexOf(10)
    const data = this.pending.subarray(0, end)
    this.pending = this.pending.subarray(end + 1)
    return result(data)
  }
  async read(n) {
    while (this.pending.length < n) await this.more()
    const data = this.pending.subarray(0, n)
    this.pending = this.pending.subarray(n)
    return data
  }
  async next() {
    const head = await this.read(9)
    const size = head.readUInt32LE(5)
    if (size > 8 * 1024 * 1024) throw Error('core frame too large')
    return { ch: head.readUInt32LE(0), kind: head[4], data: await this.read(size) }
  }
  write(ch, kind, data) { this.socket.write(frame(ch, kind, data)) }
  close() { this.socket.destroy() }
}

export function guest(term, config) {
  const a = term.argv
  if (term.state !== 'live' || !Array.isArray(a) || typeof a[1] !== 'string') return false
  const version = dirname(dirname(a[1]))
  const current = dirname(dirname(config.vm))
  const shipped = /^release-\d+\.\d+\.\d+(?:-managed-login)?$/
  const oldBundle = shipped.test(basename(current)) && shipped.test(basename(version)) &&
    dirname(version) === dirname(current) && a[1] === join(version, 'ubuntu/vm.mjs') &&
    a[0] === join(version, 'ubuntu/node-runtime/bin/node')
  return ((a[0] === config.node && a[1] === config.vm) || oldBundle) && a[2] === config.profile && term.labels?.['herdr.local-split'] !== '1' &&
    (a[3] === 'shell' || a[3] === 'reopen-shell' || (a[3] === 'split-shell' && a[7] === 'guest'))
}

export function sessionID(device, core, term) {
  const b = sha(JSON.stringify([device, core, term.address, term.created_ms])).subarray(0, 16)
  b[6] = (b[6] & 15) | 0x80
  b[8] = (b[8] & 63) | 0x80
  const s = b.toString('hex')
  return [s.slice(0,8), s.slice(8,12), s.slice(12,16), s.slice(16,20), s.slice(20)].join('-')
}

async function list(config, device) {
  const core = new Core(config.socket)
  try {
    const info = await core.line('hello', { generation: 1 })
    if (!info.core?.id) throw Error('missing core identity')
    const { terminals } = await core.line('terminal.list', {})
    return new Map(terminals.filter(t => guest(t, config) && (config.include?.(t) ?? true)).map(term =>
      [sessionID(device, info.core.id, term), { coreId: info.core.id, term }]))
  } finally { core.close() }
}

function identity(helper, account) {
  const call = (action, input) => spawnSync(helper, [action, account], { input, timeout: 4000, maxBuffer: 8192 })
  const read = call('get')
  if (read.status === 0) return createPrivateKey({ key: Buffer.from(read.stdout.toString().trim(), 'base64'), format: 'der', type: 'pkcs8' })
  if (read.status !== 3) throw Error('keychain unavailable')
  const { privateKey } = generateKeyPairSync('ed25519')
  const secret = privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64')
  if (call('save', secret).status !== 0) throw Error('keychain save failed')
  return privateKey
}

async function post(config, path, body) {
  const res = await fetch(config.base + '/relay/' + path, { method: 'POST', redirect: 'error',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + config.token() },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5000) })
  if (!res.ok) throw Error('relay request failed')
  const reply = await res.json()
  if (reply.code !== 0) throw Error('relay unavailable')
  return reply.data
}

// Disconnect only the viewer. No relay operation creates or kills a terminal.
function bind(ws, config, target, displaced) {
  ws.binaryType = 'arraybuffer'
  let viewer
  const clear = () => { viewer?.core.close(); viewer = undefined }
  const send = (op, id, bytes = Buffer.alloc(0)) => ws.send(Buffer.concat([Buffer.from([op]), id, bytes]))
  async function attach(view) {
    const { core, id } = view
    try {
      const hello = await core.line('hello', { framed: true, generation: 1 })
      if (!hello.framed || hello.core.id !== target.coreId) throw Error('core replaced')
      core.write(0, 0, rpc('terminal.attach', { terminal: target.term.address, cols: target.term.cols, rows: target.term.rows }))
      const reply = await core.next()
      if (reply.ch !== 0 || reply.kind !== 0) throw Error('attach failed')
      view.channel = result(reply.data).channel
      if (!Number.isInteger(view.channel) || view.channel <= 0 || viewer !== view) return
      core.socket.setTimeout(0)
      send(0x12, id)
      while (viewer === view) {
        const { ch, kind, data } = await core.next()
        if (viewer !== view) break
        if (ch !== view.channel) continue
        if (kind === 2) break
        if (kind !== 0) continue
        for (let offset = 0; offset < data.length; offset += 8192) {
          const deadline = Date.now() + 5000
          while (ws.bufferedAmount > 65536 && viewer === view && Date.now() < deadline) await sleep(10)
          if (viewer !== view) return
          if (ws.bufferedAmount > 65536) throw Error('slow viewer')
          send(1, id, data.subarray(offset, offset + 8192))
        }
        const credit = Buffer.alloc(4); credit.writeUInt32LE(data.length)
        core.write(ch, 1, credit)
      }
    } finally {
      if (viewer === view) { clear(); if (ws.readyState === 1) send(0x13, id) }
    }
  }
  ws.onmessage = ({ data }) => {
    if (!(data instanceof ArrayBuffer) || data.byteLength > 8209) return ws.close(4000)
    const b = Buffer.from(data), op = b[0], id = b.subarray(1, 17)
    if (op === 0x10 && b.length === 1) return
    if (op === 0x11 && b.length === 17) {
      clear(); viewer = { id, core: new Core(config.socket) }; void attach(viewer).catch(() => {}); return
    }
    if (!viewer || !id.equals(viewer.id)) return
    if (op === 0x13 && b.length === 17) return clear()
    if (!viewer.channel || viewer.core.socket.writableLength > 256 * 1024) return ws.close(4000)
    if (op === 1 && b.length > 17 && b.length <= 8209) viewer.core.write(viewer.channel, 0, b.subarray(17))
    else if (op === 2 && b.length === 21) viewer.core.write(viewer.channel, 3, Buffer.from(b.subarray(17)).swap16())
    else ws.close(4000)
  }
  ws.onclose = e => { clear(); displaced(e.code) }
  ws.onerror = () => {}
  return clear
}

export async function serve(config, key, signal) {
  const pub = Buffer.from(createPublicKey(key).export({ format: 'jwk' }).x, 'base64url')
  const deviceId = sha(pub).toString('hex')
  const signed = text => sign(null, Buffer.from(text), key).toString('base64url')
  const name = (hostname().replace(/[\x00-\x1f\x7f]/g, '').slice(0, 64).trim() || 'Mac')
  const entries = new Map()
  const stop = entry => { entry.clear?.(); entry.ws?.close() }
  const close = () => { for (const entry of entries.values()) stop(entry); entries.clear() }
  signal.addEventListener('abort', close, { once: true })
  let registered = false, pollDelay = 1500
  try {
    while (!signal.aborted) {
      try {
        if (!registered) {
          registered = (await post(config, 'register', { name, publicKey: pub.toString('base64url'),
            signature: signed('relay-v1\nregister\n' + name) })).deviceId === deviceId
          if (!registered) throw Error('wrong device')
        }
        const targets = await list(config, deviceId)
        pollDelay = 1500
        for (const [id, e] of entries) if (!targets.has(id)) { stop(e); entries.delete(id) }
        for (const [sessionId, target] of targets) {
          if (signal.aborted) break
          const entry = entries.get(sessionId) ?? { delay: 1000, next: 0 }
          entries.set(sessionId, entry)
          if (entry.ws || entry.next > Date.now()) continue
          const verifier = randomBytes(32), challenge = sha(verifier).toString('base64url')
          try {
            const { ticketId } = await post(config, 'ticket', { deviceId, sessionId, role: 'mac', challenge,
              signature: signed(['relay-v1','mac',deviceId,sessionId,challenge].join('\n')) })
            if (signal.aborted) break
            const ws = new WebSocket(config.base.replace(/^http/, 'ws') + '/relay/ws',
              { headers: { Authorization: 'Relay ' + ticketId + '.' + verifier.toString('base64url') } })
            entry.ws = ws
            const start = Date.now()
            const timeout = setTimeout(() => ws.close(), 12000)
            ws.onopen = () => clearTimeout(timeout)
            entry.clear = bind(ws, config, target, code => {
              clearTimeout(timeout)
              entry.ws = null
              if (Date.now() - start > 30000) entry.delay = 1000
              entry.next = [4409,1002,1009].includes(code) ? Infinity : Date.now() + entry.delay
              entry.delay = Math.min(30000, entry.delay * 2)
            })
          } catch { entry.next = Date.now() + entry.delay; entry.delay = Math.min(30000, entry.delay * 2) }
        }
      } catch {
        for (const [id, entry] of entries) {
          if (entry.next !== Infinity) { stop(entry); entries.delete(id) }
        }
        pollDelay = Math.min(30000, pollDelay * 2)
      }
      await sleep(pollDelay + Math.random()*500, undefined, { signal }).catch(() => {})
    }
  } finally { close(); signal.removeEventListener('abort', close) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [profile, vm, node, socket, helper, account, base] = process.argv.slice(2)
  const abort = new AbortController()
  let access, started = false, lease
  const input = createInterface({ input: process.stdin })
  input.on('line', line => {
    access = line.trim()
    clearTimeout(lease)
    lease = setTimeout(() => process.exit(0), 22000)
    if (!access || /\s/.test(access)) return process.exit(1)
    if (!started) {
      started = true
      void serve({ profile, vm, node, socket, base, token: () => access }, identity(helper, account), abort.signal)
        .catch(() => process.exit(1))
    }
  })
  input.on('close', () => { abort.abort(); process.exit(0) })
}
