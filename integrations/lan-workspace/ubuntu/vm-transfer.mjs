// DVM1: only a pinned boot image + authenticated Ubuntu desktop packages.
// Never inspect a writable guest disk, Lima home, browser or user profile.
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { matchesDigest } from './image-cache.mjs'

const format = 'duodian-vm-v1'
const magic = Buffer.from('DVM1')
const maxBytes = 2 * 1024 ** 3
const sha = () => createHash('sha256')
const uuid = s => typeof s === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(s)
const hash = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s)
const requireValid = ok => { if (!ok) throw Error('invalid transfer') }
const metadata = path => lstat(path).catch(e => { if (e.code !== 'ENOENT') throw e })
const json = async path => {
  const info = await metadata(path)
  if (!info) return null
  requireValid(info.isFile() && info.size <= 16384)
  return JSON.parse(await readFile(path, 'utf8'))
}
async function record(file, value) {
  const tmp = file + '.' + randomUUID()
  await writeFile(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx' })
  await rename(tmp, file)
}

function oss(url) {
  const u = new URL(url)
  requireValid(u.protocol === 'https:' && !u.username && !u.password && !u.port && !u.hash &&
    /^[a-z0-9-]+\.oss-cn-shenzhen\.aliyuncs\.com$/.test(u.hostname) && u.search && u.pathname !== '/')
  return u
}

function bind(cipher, meta) {
  cipher.setAAD(Buffer.from(JSON.stringify([format, meta.transferId, meta.deploymentId,
    meta.recipientEmailSha256, meta.imageSha256, meta.bytes])))
  return cipher
}
function key(value) {
  requireValid(typeof value === 'string' && /^[a-zA-Z0-9+/]{43}=$/.test(value))
  return Buffer.from(value, 'base64')
}

async function seal(path, meta, image, layer, signal) {
  const digest = sha()
  const iv = randomBytes(12)
  const cipher = bind(createCipheriv('aes-256-gcm', key(meta.key), iv), meta)
  async function* body() {
    yield Buffer.concat([magic, iv])
    for (const file of [image.disk, layer]) {
      for await (const chunk of createReadStream(file, { signal })) yield cipher.update(chunk)
    }
    yield cipher.final()
    yield cipher.getAuthTag()
  }
  await pipeline(body(), async function* (source) {
    for await (const chunk of source) { digest.update(chunk); yield chunk }
  }, createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal })
  requireValid((await lstat(path)).size === meta.bytes)
  return digest.digest('hex')
}

async function unseal(path, dir, meta, source, signal) {
  const raw = await open(path, 'r')
  const head = Buffer.alloc(16), tag = Buffer.alloc(16)
  try {
    requireValid((await raw.read(head, 0, 16, 0)).bytesRead === 16 && head.subarray(0, 4).equals(magic))
    requireValid((await raw.read(tag, 0, 16, meta.bytes - 16)).bytesRead === 16)
  } finally { await raw.close() }
  const decipher = bind(createDecipheriv('aes-256-gcm', key(meta.key), head.subarray(4)), meta)
  decipher.setAuthTag(tag)
  // Unauthenticated data is confined to a fresh 0700 staging folder. No
  // archive paths, executables or guest config are accepted from the server.
  const image = await open(join(dir, 'system.img'), 'wx', 0o600)
  try {
    const layer = await open(join(dir, 'desktop.pkg'), 'wx', 0o600)
    try {
      let left = source.size
      const digest = sha()
      for await (const chunk of createReadStream(path, { start: 16, end: meta.bytes - 17, signal })) {
        const data = decipher.update(chunk)
        const take = Math.min(left, data.length)
        if (take) {
          digest.update(data.subarray(0, take))
          await image.writeFile(data.subarray(0, take))
          left -= take
        }
        if (take < data.length) await layer.writeFile(data.subarray(take))
      }
      decipher.final()
      requireValid(!left && digest.digest('hex') === source.sha256)
      await image.sync()
      await layer.sync()
    } finally { await layer.close() }
  } finally { await image.close() }
}

// The native login supplies the API origin and a short-lived access token
// over stdin. OSS never receives either. Errors exposed to UI are enum keys.
export function transferClient({ auth, source, progress, signal, fetcher = fetch }) {
  const { owner, accessToken, base } = auth
  requireValid(hash(owner) && accessToken && hash(source.sha256) && Number.isSafeInteger(source.size) && source.size > 0)
  async function api(route, body) {
    const res = await fetcher(base + '/vm-transfers/' + route, {
      redirect: 'error', method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + accessToken, ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(25000)]),
    })
    if (res.status === 404) progress('unavailable')
    if (res.status === 401 || res.status === 403) progress('denied')
    if (res.status === 409 || res.status === 410) progress('conflict')
    requireValid(res.ok)
    let length = 0
    const chunks = []
    for await (const chunk of res.body) {
      length += chunk.length
      requireValid(length <= 65536)
      chunks.push(chunk)
    }
    const reply = JSON.parse(Buffer.concat(chunks))
    requireValid(reply?.code === 0)
    return reply.data
  }
  const timeout = () => AbortSignal.any([signal, AbortSignal.timeout(15 * 60000)])
  const check = meta => {
    requireValid(uuid(meta?.transferId) && uuid(meta.deploymentId) && hash(meta.recipientEmailSha256) &&
      meta.format === format && meta.imageSha256 === source.sha256 && Number.isSafeInteger(meta.bytes) &&
      meta.bytes > source.size + 32 && meta.bytes <= maxBytes)
  }
  async function outgoing(assignment) {
    requireValid(uuid(assignment.deploymentId) && hash(assignment.owner))
    progress('status')
    const data = await api('outgoing/' + assignment.deploymentId)
    if (data === null) return 'unsent'
    requireValid(data?.recipientEmailSha256 === assignment.owner && data.deploymentId === assignment.deploymentId &&
      ['uploading', 'ready', 'claimed', 'imported', 'expired', 'revoked'].includes(data.state))
    return data.state
  }
  async function upload(dir, assignment, image) {
    const state = await outgoing(assignment)
    if (!['unsent', 'uploading', 'expired'].includes(state)) return state
    progress('packing')
    const environment = await json(join(dir, 'environment.json'))
    const layer = join(dir, 'desktop.pkg')
    const info = await metadata(layer)
    requireValid(environment?.deploymentId === assignment.deploymentId && environment.imageSha256 === source.sha256 &&
      image.sha256 === source.sha256 && await matchesDigest(image.disk, source.sha256) && info?.isFile() &&
      info.size > 0 && info.size + source.size + 32 <= maxBytes)
    const request = { deploymentId: assignment.deploymentId, recipientEmailSha256: assignment.owner,
      format, imageSha256: source.sha256, bytes: source.size + info.size + 32 }
    const init = await api('init', request)
    const meta = { ...request, transferId: init.transferId, key: init.key }
    check(meta)
    const temp = await mkdtemp(join(dir, '.upload-'))
    try {
      const file = join(temp, 'package')
      const sha256 = await seal(file, meta, image, layer, signal)
      progress('upload')
      const response = await fetcher(oss(init.uploadUrl), {
        redirect: 'error', method: 'PUT', signal: timeout(), duplex: 'half',
        headers: { 'Content-Length': String(meta.bytes), 'Content-Type': 'application/octet-stream' },
        body: createReadStream(file, { signal }),
      })
      await response.body?.cancel()
      requireValid(response.ok)
      progress('complete')
      const result = await api(meta.transferId + '/complete', { bytes: meta.bytes, sha256 })
      requireValid(result?.state === 'ready')
      return 'ready'
    } finally { await rm(temp, { recursive: true, force: true }) }
  }

  async function receive(root) {
    const dest = join(root, 'imported')
    const existing = await metadata(dest)
    if (existing) requireValid(existing.isDirectory())
    let receipt = await json(join(dest, 'receipt.json'))
    if (existing) {
      requireValid(receipt?.owner === owner && uuid(receipt.deploymentId) && uuid(receipt.transferId) &&
        uuid(receipt.clientId) && typeof receipt.confirmed === 'boolean' && hash(receipt.imageSha256))
    } else {
      progress('claim')
      // Stable across retries including a crash after the server grants the lease.
      const idFile = join(root, 'receiver.json')
      let client = await json(idFile)
      if (!client) {
        client = { clientId: randomUUID(), owner }
        await record(idFile, client)
      }
      requireValid(client.owner === owner && uuid(client.clientId))
      const meta = await api('claim', { clientId: client.clientId, format })
      if (meta === null) progress('empty')
      check(meta)
      requireValid(meta.recipientEmailSha256 === owner && hash(meta.sha256))
      const tmp = await mkdtemp(join(root, '.receive-'))
      try {
        progress('download')
        const response = await fetcher(oss(meta.downloadUrl), { redirect: 'error', signal: timeout() })
        requireValid(response.status === 200 && !response.headers.get('content-encoding'))
        const path = join(tmp, 'package')
        const digest = sha()
        let bytes = 0
        await pipeline(response.body, async function* (stream) {
          for await (const chunk of stream) {
            bytes += chunk.length
            requireValid(bytes <= meta.bytes)
            digest.update(chunk)
            yield chunk
          }
        }, createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal })
        progress('verify')
        requireValid(bytes === meta.bytes && digest.digest('hex') === meta.sha256)
        await unseal(path, tmp, meta, source, signal)
        await rm(path)
        receipt = { ...client, deploymentId: meta.deploymentId, transferId: meta.transferId,
          imageSha256: meta.imageSha256, confirmed: false }
        await record(join(tmp, 'receipt.json'), receipt)
        requireValid(!await metadata(dest))
        await rename(tmp, dest)
      } finally { await rm(tmp, { recursive: true, force: true }) }
    }
    const disk = join(dest, 'system.img')
    return {
      deploymentId: receipt.deploymentId, layer: join(dest, 'desktop.pkg'),
      image: async () => {
        requireValid(receipt.imageSha256 === source.sha256 && (await lstat(disk)).isFile() &&
          await matchesDigest(disk, source.sha256))
        return { disk, sha256: source.sha256 }
      },
      ack: receipt.confirmed ? null : async () => {
        const result = await api(receipt.transferId + '/ack', { clientId: receipt.clientId, deploymentId: receipt.deploymentId })
        requireValid(result?.state === 'imported')
        await record(join(dest, 'receipt.json'), { ...receipt, confirmed: true })
      },
    }
  }
  return { upload, outgoing, receive }
}
