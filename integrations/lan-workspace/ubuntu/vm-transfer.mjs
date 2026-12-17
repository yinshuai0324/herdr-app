// DVM1: a pinned boot image + authenticated Ubuntu desktop packages. The
// client never inspects a writable guest disk for that format.
// DVM2 is a private disk format. It must not be used for cross-account delivery.
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { matchesDigest } from './image-cache.mjs'

const format = 'duodian-vm-v1'
export const diskFormat = 'duodian-vm-v2'
const formats = [diskFormat, format]
const magic = Buffer.from('DVM1')
const diskMagic = Buffer.from('DVM2')
const containerMagic = Buffer.from('DVD1')
const maxBytes = 2 * 1024 ** 3
// A 20 GiB guest disk is mostly hole, so the sealed container of a real 开户机 is
// a few gigabytes. This is the cap on that container, not on the disk: OSS accepts
// at most 5 GiB in one presigned PUT, so raising it needs a multipart contract.
export const maxDiskBytes = Math.floor(4.5 * 1024 ** 3)
const blockSize = 64 * 1024
const headBytes = 16
const tailBytes = 16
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
  try {
    await writeFile(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx' })
    await rename(tmp, file)
  } finally { await rm(tmp, { force: true }) }
}

// Called under the profile's lockf. An interrupted worker cannot run alongside
// us. Only remove known regular files in staging folders carrying our marker.
const stageMarker = '.duodian-stage'
async function staging(root, type, id) {
  const dir = await mkdtemp(join(root, '.' + type + '-'))
  await writeFile(join(dir, stageMarker), id, { mode: 0o600, flag: 'wx' })
  return dir
}
async function recoverStaging(root, type, id) {
  if (!(await metadata(root))?.isDirectory()) return
  const pattern = type === 'upload' ? /^\.upload-[a-zA-Z0-9]{6}$/ : /^\.receive-[a-zA-Z0-9]{6}$/
  const allowed = type === 'upload' ? ['package', 'container']
    : ['package', 'disk.img', 'system.img', 'desktop.pkg', 'receipt.json']
  for (const name of await readdir(root)) {
    if (!pattern.test(name)) continue
    const dir = join(root, name)
    if (!(await metadata(dir))?.isDirectory()) continue
    const marker = join(dir, stageMarker)
    const mark = await metadata(marker)
    if (!mark?.isFile() || mark.size !== id.length || await readFile(marker, 'utf8') !== id) continue
    const files = (await readdir(dir)).filter(f => f !== stageMarker)
    if (files.some(f => !allowed.includes(f))) continue
    const stats = await Promise.all(files.map(f => metadata(join(dir, f))))
    if (stats.some(info => !info?.isFile())) continue
    for (const f of files) await rm(join(dir, f))
    await rm(marker)
    await rmdir(dir)
  }
}

const validReceipt = (receipt, owner) => receipt?.owner === owner && uuid(receipt.deploymentId) &&
  uuid(receipt.transferId) && uuid(receipt.clientId) && typeof receipt.confirmed === 'boolean' &&
  hash(receipt.imageSha256) && formats.includes(receipt.format ?? format) &&
  ((receipt.format ?? format) === format || Number.isSafeInteger(receipt.capacity) && hash(receipt.diskSha256) &&
    typeof receipt.guestUser === 'string' && Number.isInteger(receipt.uid) && receipt.uid >= 1 && receipt.uid <= 65534)

async function localReceipt(root, owner) {
  const dir = join(root, 'imported')
  const info = await metadata(dir)
  if (!info) return null
  requireValid(info.isDirectory())
  const receipt = await json(join(dir, 'receipt.json'))
  const client = await json(join(root, 'receiver.json'))
  requireValid(validReceipt(receipt, owner) && client?.owner === owner && client.clientId === receipt.clientId)
  return receipt
}

// Validate everything before stopping the VM. Never recursively sweep an inbox:
// even a valid delivery may have unrelated files next to it.
export async function prepareRemoval(root) {
  const owner = /\/received-([a-f0-9]{64})$/.exec(root)?.[1]
  requireValid(owner && (await lstat(root)).isDirectory())
  const assignment = await json(join(root, 'account-browser.json'))
  const receipt = await localReceipt(root, owner)
  requireValid(receipt && (!assignment || (assignment.owner === owner &&
    assignment.deploymentId === receipt.deploymentId)))
  const dir = join(root, 'imported')
  const files = receipt.format === diskFormat ? ['disk.img'] : ['system.img', 'desktop.pkg']
  for (const name of await readdir(dir)) {
    requireValid((name === 'receipt.json' || files.includes(name)) && (await lstat(join(dir, name))).isFile())
  }
  return async () => {
    const current = await localReceipt(root, owner)
    requireValid(current?.transferId === receipt.transferId && current.deploymentId === receipt.deploymentId)
    for (const name of files) await rm(join(dir, name), { force: true })
    await rm(join(dir, 'receipt.json'))
    await rmdir(dir)
  }
}

function oss(url) {
  const u = new URL(url)
  requireValid(u.protocol === 'https:' && !u.username && !u.password && !u.port && !u.hash &&
    /^[a-z0-9-]+\.oss-cn-shenzhen\.aliyuncs\.com$/.test(u.hostname) && u.search && u.pathname !== '/')
  return u
}

function bind(cipher, meta, fmt = format) {
  cipher.setAAD(Buffer.from(JSON.stringify([fmt, meta.transferId, meta.deploymentId,
    meta.recipientEmailSha256, meta.imageSha256, meta.bytes])))
  return cipher
}
function key(value) {
  requireValid(typeof value === 'string' && /^[a-zA-Z0-9+/]{43}=$/.test(value))
  return Buffer.from(value, 'base64')
}
const aborted = signal => { if (signal?.aborted) throw signal.reason ?? Error('aborted') }
const zeros = length => Buffer.alloc(length)

// Sparse-aware container: 16 reserved envelope bytes, a JSON manifest, then one
// record per block that holds data. The reserved head and tail keep the sealed
// object exactly as long as the container, so its length can be declared to the
// server before the disk is encrypted.
function manifestBlock(state) {
  const body = Buffer.from(JSON.stringify(state.manifest), 'utf8')
  requireValid(body.length > 0 && body.length <= 65536)
  const head = Buffer.alloc(8)
  containerMagic.copy(head, 0)
  head.writeUInt32LE(body.length, 4)
  return Buffer.concat([head, body])
}
async function packDisk(disk, out, manifest, signal, step, scratch) {
  const source = await open(disk, 'r')
  let target
  try {
    const info = await source.stat()
    // The disk is sparse, so its capacity says nothing about the delivered size.
    // `write` caps the packed container instead.
    requireValid(info.isFile() && info.size > blockSize)
    const state = { manifest: { capacity: info.size, blockSize, ...manifest }, offset: headBytes, bytes: 0 }
    target = await open(out, 'wx', 0o600)
    const empty = zeros(blockSize)
    const block = Buffer.allocUnsafe(blockSize)
    const write = async buffer => {
      const data = scratch.update(buffer)
      requireValid(data.length === buffer.length &&
        (await target.write(data, 0, data.length, state.offset)).bytesWritten === data.length)
      state.offset += buffer.length
      if (state.offset + tailBytes > maxDiskBytes) throw Error('disk too large')
    }
    await target.write(zeros(headBytes), 0, headBytes, 0)
    await write(manifestBlock(state))
    let index = 0
    for (;;) {
      aborted(signal)
      const { bytesRead } = await source.read(block, 0, blockSize, index * blockSize)
      if (!bytesRead) break
      const data = block.subarray(0, bytesRead)
      if (!data.equals(empty)) {
        const packed = deflateRawSync(data, { level: 1 })
        const literal = packed.length >= bytesRead
        const body = literal ? Buffer.from(data) : packed
        const header = Buffer.alloc(17)
        header.writeBigUInt64LE(BigInt(index), 0)
        header.writeUInt32LE(bytesRead, 8)
        header.writeUInt32LE(body.length, 12)
        header.writeUInt8(literal ? 0 : 1, 16)
        await write(header)
        await write(body)
        state.bytes += bytesRead
        step(state.bytes)
      }
      index++
    }
    requireValid(state.offset > headBytes && !scratch.final().length)
    // sealDisk overwrites the reserved head and appends the tag, so this is the
    // final object length: the container plus 16 tag bytes.
    return state.offset + tailBytes
  } finally {
    await source.close()
    if (target) await target.close()
  }
}

// AES-256-GCM is a stream mode here: ciphertext is as long as the plaintext, so
// the container is encrypted over itself and never copied a second time.
async function sealDisk(path, meta, signal, step, scratch) {
  const file = await open(path, 'r+')
  try {
    const iv = randomBytes(12)
    const cipher = bind(createCipheriv('aes-256-gcm', key(meta.key), iv), meta, diskFormat)
    const digest = sha()
    const head = Buffer.concat([diskMagic, iv])
    await file.write(head, 0, headBytes, 0)
    digest.update(head)
    let written = headBytes
    const buffer = Buffer.allocUnsafe(1 << 20)
    for (;;) {
      aborted(signal)
      const { bytesRead } = await file.read(buffer, 0, buffer.length, written)
      if (!bytesRead) break
      const data = cipher.update(scratch.update(buffer.subarray(0, bytesRead)))
      requireValid(data.length === bytesRead)
      requireValid((await file.write(data, 0, data.length, written)).bytesWritten === data.length)
      digest.update(data)
      written += data.length
      step(written)
    }
    requireValid(!scratch.final().length)
    const tail = Buffer.concat([cipher.final(), cipher.getAuthTag()])
    requireValid(tail.length === tailBytes && written + tail.length === meta.bytes)
    await file.write(tail, 0, tail.length, written)
    digest.update(tail)
    await file.truncate(written + tail.length)
    await file.sync()
    return digest.digest('hex')
  } finally { await file.close() }
}

async function unpackDisk(path, meta, dir, signal) {
  const file = await open(path, 'r')
  let target
  try {
    const head = Buffer.alloc(headBytes)
    requireValid((await file.read(head, 0, headBytes, 0)).bytesRead === headBytes && head.subarray(0, 4).equals(diskMagic))
    const tag = Buffer.alloc(tailBytes)
    requireValid((await file.read(tag, 0, tailBytes, meta.bytes - tailBytes)).bytesRead === tailBytes)
    const decipher = bind(createDecipheriv('aes-256-gcm', key(meta.key), head.subarray(4)), meta, diskFormat)
    decipher.setAuthTag(tag)
    const source = await open(path, 'r')
    try {
      const chunk = Buffer.allocUnsafe(1 << 18)
      // The ciphertext stops where the appended tag begins.
      const bodyEnd = meta.bytes - tailBytes
      let have = Buffer.alloc(0), from = 0, offset = headBytes, plain = 0
      const take = async length => {
        const into = Buffer.alloc(length)
        let got = 0
        while (got < length) {
          if (from === have.length) {
            const want = Math.min(chunk.length, bodyEnd - offset)
            const { bytesRead } = want > 0 ? await source.read(chunk, 0, want, offset) : { bytesRead: 0 }
            requireValid(bytesRead > 0)
            offset += bytesRead
            have = decipher.update(chunk.subarray(0, bytesRead))
            plain += have.length
            from = 0
          }
          const n = Math.min(length - got, have.length - from)
          have.copy(into, got, from, from + n)
          got += n
          from += n
        }
        return into
      }
      const start = await take(8)
      const length = start.readUInt32LE(4)
      requireValid(start.subarray(0, 4).equals(containerMagic) && length > 0 && length <= 65536)
      const manifest = JSON.parse((await take(length)).toString('utf8'))
      const { capacity, blockSize: size } = manifest
      // The plaintext body runs from after the envelope header to the tag.
      const total = bodyEnd - headBytes
      let used = 8 + length
      requireValid(8 + length <= total - 17 && Number.isSafeInteger(capacity) && capacity > 0 &&
        size === blockSize && Number.isSafeInteger(manifest.uid) && manifest.uid >= 1 && manifest.uid <= 65534 &&
        typeof manifest.guestUser === 'string')
      target = await open(join(dir, 'disk.img'), 'w', 0o600)
      await target.truncate(capacity)
      const digest = sha()
      const empty = zeros(blockSize)
      let last = -1, filled = 0
      const fill = until => {
        requireValid(until >= filled && until <= capacity)
        while (filled < until) {
          const n = Math.min(until - filled, blockSize)
          digest.update(empty.subarray(0, n))
          filled += n
        }
      }
      for (;;) {
        aborted(signal)
        if (used === total) break
        requireValid(used + 17 <= total)
        const header = await take(17)
        const index = Number(header.readBigUInt64LE(0))
        const raw = header.readUInt32LE(8)
        const packed = header.readUInt32LE(12)
        const kind = header.readUInt8(16)
        // Skipped holes make the indices jump, so they must only ever rise.
        requireValid(index > last && raw >= 1 && raw <= blockSize && packed >= 1 && packed <= raw &&
          (kind === 0 ? packed === raw : kind === 1) && index * blockSize + raw <= capacity)
        const body = await take(packed)
        const data = kind === 0 ? body : inflateRawSync(body, { maxOutputLength: raw })
        requireValid(data.length === raw)
        const pos = index * blockSize
        await target.write(data, 0, raw, pos)
        // `filled` counts every digested byte, so the holes before a block and the
        // block itself have to move it together.
        fill(pos)
        digest.update(data)
        filled = pos + raw
        used += 17 + packed
        last = index
      }
      requireValid(plain === total)
      requireValid(decipher.final().length === 0)
      fill(capacity)
      await target.sync()
      return { disk: join(dir, 'disk.img'), sha256: digest.digest('hex'), manifest }
    } finally { await source.close() }
  } finally {
    await file.close()
    if (target) await target.close()
  }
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
export function transferClient({ auth, source, progress, signal, fetcher = fetch, claimFormat = format }) {
  const { owner, accessToken, base } = auth
  requireValid(formats.includes(claimFormat))
  requireValid(hash(owner) && accessToken && hash(source.sha256) && Number.isSafeInteger(source.size) && source.size > 0)
  async function api(route, body, timeoutMs = 25000) {
    const res = await fetcher(base + '/vm-transfers/' + route, {
      redirect: 'error', method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + accessToken, ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    })
    if (res.status === 404) progress('unavailable')
    if (res.status === 401 || res.status === 403) progress('denied')
    if (res.status === 409 || res.status === 410) progress('conflict')
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      throw Object.assign(Error('transfer request failed'), { status: res.status })
    }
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
  // A whole guest disk is far larger than the pinned image plus its packages.
  const diskTimeout = () => AbortSignal.any([signal, AbortSignal.timeout(90 * 60000)])
  const check = meta => {
    requireValid(uuid(meta?.transferId) && uuid(meta.deploymentId) && hash(meta.recipientEmailSha256) &&
      hash(meta.imageSha256) && formats.includes(meta.format) && Number.isSafeInteger(meta.bytes) &&
      (meta.format === diskFormat
        ? meta.bytes > 64 && meta.bytes <= maxDiskBytes
        : meta.imageSha256 === source.sha256 && meta.bytes > source.size + 32 && meta.bytes <= maxBytes))
  }
  async function put(url, path, meta) {
    let sent = 0, mark = 0
    const count = new Transform({ transform(chunk, _enc, done) {
      sent += chunk.length
      if (sent - mark >= 268435456) { mark = sent; progress('upload', { sent }) }
      done(null, chunk)
    } })
    const response = await fetcher(oss(url), {
      redirect: 'error', method: 'PUT', signal: meta.format === diskFormat ? diskTimeout() : timeout(),
      duplex: 'half', headers: { 'Content-Length': String(meta.bytes), 'Content-Type': 'application/octet-stream' },
      body: createReadStream(path, { signal }).pipe(count),
    })
    await response.body?.cancel()
    requireValid(response.ok && sent === meta.bytes)
  }
  async function outgoing(assignment, stage = 'status') {
    requireValid(uuid(assignment.deploymentId) && hash(assignment.owner))
    progress(stage)
    const data = await api('outgoing?deploymentId=' + assignment.deploymentId)
    if (data === null) return 'unsent'
    requireValid(data?.recipientEmailSha256 === assignment.owner && data.deploymentId === assignment.deploymentId &&
      ['uploading', 'verifying', 'ready', 'claimed', 'imported', 'expired', 'revoked'].includes(data.state))
    return data.state
  }

  // A gateway timeout during the server's copy + SHA check doesn't invalidate
  // the PUT. Save only the idempotent completion request, never the key or URL.
  async function complete(dir, assignment, ticket) {
    const file = join(dir, '.verification.json')
    requireValid(ticket.deploymentId === assignment.deploymentId && ticket.owner === assignment.owner &&
      uuid(ticket.transferId) && hash(ticket.sha256) && Number.isSafeInteger(ticket.bytes) &&
      (ticket.format === diskFormat ? ticket.owner === owner && ticket.bytes > 64 && ticket.bytes <= maxDiskBytes
        : ticket.format === format && ticket.bytes > source.size + 32 && ticket.bytes <= maxBytes))
    progress('complete')
    let result
    try {
      result = await api('complete?transferId=' + ticket.transferId, { bytes: ticket.bytes, sha256: ticket.sha256 }, 10 * 60000)
    } catch (error) {
      aborted(signal)
      if (error.status && error.status < 500 && error.status !== 408) {
        if ([400, 409, 410].includes(error.status)) await rm(file, { force: true })
        throw error
      }
      const state = await outgoing(assignment, 'verifying')
      if (['uploading', 'verifying', 'unsent'].includes(state)) return 'verifying'
      result = { state }
    }
    if (result?.state === 'verifying') return 'verifying'
    requireValid(['ready', 'claimed', 'imported', 'expired', 'revoked'].includes(result?.state))
    await rm(file, { force: true })
    return result.state
  }
  async function status(dir, assignment) {
    requireValid(uuid(assignment.deploymentId))
    await recoverStaging(dir, 'upload', assignment.deploymentId)
    const state = await outgoing(assignment)
    const file = join(dir, '.verification.json')
    const ticket = await json(file)
    if (!ticket) return state
    if (state === 'uploading') return complete(dir, assignment, ticket)
    if (state !== 'verifying') await rm(file, { force: true })
    return state
  }
  async function finishUpload(dir, assignment, file, meta, url, sha256) {
    progress('upload')
    await put(url, file, meta)
    const ticket = { deploymentId: assignment.deploymentId, owner: assignment.owner,
      transferId: meta.transferId, format: meta.format, bytes: meta.bytes, sha256 }
    await record(join(dir, '.verification.json'), ticket)
    return complete(dir, assignment, ticket)
  }
  async function upload(dir, assignment, image) {
    const state = await status(dir, assignment)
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
    const temp = await staging(dir, 'upload', assignment.deploymentId)
    try {
      const file = join(temp, 'package')
      const sha256 = await seal(file, meta, image, layer, signal)
      return await finishUpload(dir, assignment, file, meta, init.uploadUrl, sha256)
    } finally { await rm(temp, { recursive: true, force: true }) }
  }

  // No plaintext intermediate, even if the process dies while awaiting init.
  // The scratch key and tag exist only for this run, never in a file or API.
  async function uploadDisk(dir, assignment, diskPath, guest) {
    requireValid(assignment.owner === owner)
    const state = await status(dir, assignment)
    if (!['unsent', 'uploading', 'expired'].includes(state)) return state
    const environment = await json(join(dir, 'environment.json'))
    requireValid(environment?.deploymentId === assignment.deploymentId && hash(environment.imageSha256))
    const temp = await staging(dir, 'upload', assignment.deploymentId)
    const scratchKey = randomBytes(32)
    try {
      progress('packing')
      const container = join(temp, 'container')
      const iv = randomBytes(12)
      const scratch = createCipheriv('aes-256-gcm', scratchKey, iv)
      let last = 0
      const bytes = await packDisk(diskPath, container, { ...guest, baseImageSha256: environment.imageSha256 },
        signal, packed => { if (packed - last >= 268435456) { last = packed; progress('packing', { packed }) } }, scratch)
      const request = { deploymentId: assignment.deploymentId, recipientEmailSha256: assignment.owner,
        format: diskFormat, imageSha256: environment.imageSha256, bytes }
      const init = await api('init', request)
      const meta = { ...request, transferId: init.transferId, key: init.key }
      check(meta)
      let sealed = 0
      const unstage = createDecipheriv('aes-256-gcm', scratchKey, iv)
      unstage.setAuthTag(scratch.getAuthTag())
      const sha256 = await sealDisk(container, meta, signal, done => {
        if (done - sealed >= 536870912) { sealed = done; progress('packing', { sealed: done }) }
      }, unstage)
      return await finishUpload(dir, assignment, container, meta, init.uploadUrl, sha256)
    } finally {
      scratchKey.fill(0)
      await rm(temp, { recursive: true, force: true })
    }
  }

  async function receive(root) {
    await recoverStaging(root, 'receive', owner)
    const dest = join(root, 'imported')
    let receipt = await localReceipt(root, owner)
    if (auth.localOnly !== undefined && auth.localOnly !== Boolean(receipt)) {
      progress('local')
      throw Error('local delivery changed')
    }
    if (!receipt) {
      // Do not claim a new object into a partially removed or unrelated VM.
      requireValid(!await metadata(join(root, 'account-browser.json')))
      progress('claim')
      // Stable across retries including a crash after the server grants the lease.
      const idFile = join(root, 'receiver.json')
      let client = await json(idFile)
      if (!client) {
        client = { clientId: randomUUID(), owner }
        await record(idFile, client)
      }
      requireValid(client.owner === owner && uuid(client.clientId))
      const meta = await api('claim', { clientId: client.clientId, format: claimFormat })
      if (meta === null) progress('empty')
      if (meta && meta.format !== claimFormat) {
        progress('unsupported')
        throw Error('unsupported transfer')
      }
      check(meta)
      requireValid(meta.recipientEmailSha256 === owner && hash(meta.sha256))
      const whole = meta.format === diskFormat
      const tmp = await staging(root, 'receive', owner)
      try {
        progress('download')
        const response = await fetcher(oss(meta.downloadUrl), {
          redirect: 'error', signal: whole ? diskTimeout() : timeout(),
        })
        requireValid(response.status === 200 && !response.headers.get('content-encoding'))
        const path = join(tmp, 'package')
        const digest = sha()
        let bytes = 0, mark = 0
        await pipeline(response.body, async function* (stream) {
          for await (const chunk of stream) {
            bytes += chunk.length
            requireValid(bytes <= meta.bytes)
            if (bytes - mark >= 268435456) { mark = bytes; progress('download', { received: bytes }) }
            digest.update(chunk)
            yield chunk
          }
        }, createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal })
        progress('verify')
        requireValid(bytes === meta.bytes && digest.digest('hex') === meta.sha256)
        receipt = { ...client, deploymentId: meta.deploymentId, transferId: meta.transferId,
          imageSha256: meta.imageSha256, format: meta.format, confirmed: false }
        if (whole) {
          const unpacked = await unpackDisk(path, meta, tmp, signal)
          const { capacity, guestUser, uid } = unpacked.manifest
          requireValid(validReceipt({ ...receipt, capacity, diskSha256: unpacked.sha256, guestUser, uid }, owner))
          Object.assign(receipt, { capacity, diskSha256: unpacked.sha256, guestUser, uid })
        } else {
          await unseal(path, tmp, meta, source, signal)
        }
        await rm(path)
        requireValid(validReceipt(receipt, owner))
        await record(join(tmp, 'receipt.json'), receipt)
        requireValid(!await metadata(dest))
        await rm(join(tmp, stageMarker))
        await rename(tmp, dest)
      } finally { await rm(tmp, { recursive: true, force: true }) }
    }
    const ack = receipt.confirmed ? null : async () => {
      const result = await api('ack?transferId=' + receipt.transferId, { clientId: receipt.clientId, deploymentId: receipt.deploymentId })
      requireValid(result?.state === 'imported')
      await record(join(dest, 'receipt.json'), { ...receipt, confirmed: true })
    }
    if ((receipt.format ?? format) === diskFormat) {
      // The delivered guest disk is the environment: no package layer, no rebuild.
      const disk = join(dest, 'disk.img')
      return {
        deploymentId: receipt.deploymentId, format: diskFormat, layer: null, ack,
        imageSha256: receipt.imageSha256,
        guest: { name: receipt.guestUser, uid: receipt.uid }, capacity: receipt.capacity,
        image: async () => {
          const info = await lstat(disk)
          requireValid(info.isFile() && info.size === receipt.capacity)
          return { disk, sha256: receipt.diskSha256 }
        },
      }
    }
    const disk = join(dest, 'system.img')
    return {
      deploymentId: receipt.deploymentId, format, imageSha256: receipt.imageSha256,
      layer: join(dest, 'desktop.pkg'), ack,
      image: async () => {
        requireValid(receipt.imageSha256 === source.sha256 && (await lstat(disk)).isFile() &&
          await matchesDigest(disk, source.sha256))
        return { disk, sha256: source.sha256 }
      },
    }
  }
  return { upload, uploadDisk, outgoing, status, receive }
}
