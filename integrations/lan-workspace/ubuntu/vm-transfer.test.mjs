import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import test from 'node:test'
import { accountBrowser, browserHome, browserTemplate } from './account-browser.mjs'
import { transferClient } from './vm-transfer.mjs'
import { template } from './vm.mjs'

const digest = data => createHash('sha256').update(data).digest('hex')
const owner = digest('peer@example.com')
const base = 'https://test.invalid/client'
const grant = { base, owner, expectedIp: '203.0.113.20', proxyYaml: 'private-yaml', accessToken: 'receiver' }
const admin = { base, owner: digest('operator'), accessToken: 'operator', recipient: owner }
const url = 'https://private-test.oss-cn-shenzhen.aliyuncs.com/transfer?signature=fixture'

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'duodian-transfer-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const inbox = join(home, 'received-' + owner)
  await mkdir(inbox)
  const disk = join(home, 'base.img')
  const system = randomBytes(175351)
  const source = { size: system.length, sha256: digest(system) }
  const image = { disk, sha256: source.sha256 }
  await writeFile(disk, system)
  const layer = randomBytes(83252)
  const assignment = { owner, deploymentId: randomUUID() }
  await writeFile(join(home, 'environment.json'), JSON.stringify({ ...assignment, imageSha256: image.sha256 }))
  await writeFile(join(home, 'desktop.pkg'), layer)
  const server = { claims: [], acknowledgements: 0, state: null, key: randomBytes(32).toString('base64'), transferId: randomUUID() }
  const reply = data => Response.json({ code: 0, data })
  async function fetcher(target, options) {
    assert.equal(options.redirect, 'error')
    if (target instanceof URL) {
      assert.equal(target.href, url)
      assert.equal(options.headers?.Authorization, undefined)
      if (options.method === 'PUT') {
        server.file = await buffer(options.body)
        assert.equal(server.file.length, Number(options.headers['Content-Length']))
        return new Response(null)
      }
      return new Response(server.file)
    }
    assert.ok(target.startsWith(base + '/vm-transfers/'))
    const body = options.body && JSON.parse(options.body)
    const token = options.headers.Authorization
    if (target.endsWith('/claim')) {
      assert.equal(token, 'Bearer receiver')
      server.claims.push(body.clientId)
      return reply({ ...server.meta, key: server.key, downloadUrl: server.url ?? url, ...server.override })
    }
    if (target.endsWith('/ack')) {
      assert.equal(token, 'Bearer receiver')
      assert.equal(body.clientId, server.claims[0])
      assert.equal(body.deploymentId, server.meta.deploymentId)
      ++server.acknowledgements
      if (server.noAck) return new Response(null, { status: 503 })
      server.state = 'imported'
      return reply({ state: server.state })
    }
    assert.equal(token, 'Bearer operator')
    if (target.includes('/outgoing/')) return reply(server.state && { ...server.meta, state: server.state })
    if (target.endsWith('/init')) {
      server.meta = { ...body, transferId: server.transferId }
      server.state = 'uploading'
      return reply({ transferId: server.transferId, key: server.key, uploadUrl: url })
    }
    assert.ok(target.endsWith('/complete'))
    assert.equal(body.sha256, digest(server.file))
    server.meta.sha256 = body.sha256
    server.state = 'ready'
    return reply({ state: 'ready' })
  }
  const client = auth => transferClient({ auth, fetcher, source, progress() {}, signal: new AbortController().signal })
  const sender = client(admin)
  const receiver = client(grant)
  return { home, inbox, source, fetcher, server, sender, receiver, layer, system, image, assignment,
    upload: () => sender.upload(home, assignment, image) }
}

test('encrypted transfer uses only pinned image and desktop cache, installation can resume without cloud keys', async t => {
  const f = await fixture(t)
  const { home, server, receiver, inbox } = f
  await writeFile(join(home, 'diffdisk'), 'non-portable-data')
  assert.equal(await f.upload(), 'ready')
  assert.equal(server.file.length, f.layer.length + f.system.length + 32)
  assert.ok(!server.file.includes(f.layer.subarray(0, 32)))
  assert.ok(!server.file.includes(f.system.subarray(0, 32)))
  const entry = await receiver.receive(inbox)
  assert.deepEqual(await readFile((await entry.image()).disk), f.system)
  assert.deepEqual(await readFile(entry.layer), f.layer)
  assert.equal(server.acknowledgements, 0)
  server.noAck = true
  await assert.rejects(entry.ack())
  server.noAck = false
  await (await receiver.receive(inbox)).ack()
  assert.equal(await f.sender.outgoing(f.assignment), 'imported')
  assert.equal(await f.upload(), 'imported')
  assert.equal((await receiver.receive(inbox)).ack, null)
  assert.equal(server.claims.length, 1)
  const receipt = await readFile(join(inbox, 'imported/receipt.json'), 'utf8')
  for (const s of [server.key, url, grant.proxyYaml, grant.accessToken]) assert.ok(!receipt.includes(s))
})

test('reject alias to another user, tampering with recomputed SHA, replay, truncation, untrusted URLs and occupied destination', async t => {
  const f = await fixture(t)
  await f.upload()
  const { server, receiver, inbox } = f
  const original = Buffer.from(server.file)
  for (const change of [{ recipientEmailSha256: admin.owner }, { deploymentId: randomUUID() },
    { downloadUrl: 'https://bad.invalid/obj' }, { downloadUrl: 'http://private.oss-cn-shenzhen.aliyuncs.com/path?bad' },
    { imageSha256: '0'.repeat(64) }, { bytes: 100 }, { wrongTag: true }, { truncated: true }]) {
    server.file = Buffer.from(original)
    if (change.wrongTag) server.file[41] ^= 1
    if (change.truncated) server.file = server.file.subarray(0, -1)
    server.override = { ...change, sha256: digest(server.file) }
    await assert.rejects(receiver.receive(inbox))
    assert.deepEqual(await readdir(inbox), ['receiver.json'])
  }
  assert.equal(new Set(server.claims).size, 1)
  assert.equal(server.acknowledgements, 0)
  await mkdir(join(inbox, 'imported'))
  await writeFile(join(inbox, 'imported/preserve'), 'old')
  await assert.rejects(receiver.receive(inbox))
  assert.equal(await readFile(join(inbox, 'imported/preserve'), 'utf8'), 'old')
})

test('only an IP-verified, displayed desktop can acknowledge, repeated opens use the local VM', async t => {
  const f = await fixture(t)
  await f.upload()
  const { server, inbox, home, source, image, fetcher } = f
  const info = { vmType: 'vz', arch: 'aarch64', cpus: 2, memory: 2 * 1024 ** 3, disk: 20 * 1024 ** 3,
    config: browserTemplate(template, image), status: 'Stopped' }
  const ctl = async op => {
    if (op === 'create') {
      const path = join(browserHome(inbox, home), 'ubuntu')
      await mkdir(path)
      await writeFile(join(path, 'lima.yaml'), 'fixture')
    }
    if (op === 'list') return JSON.stringify(info)
    if (op === 'start') info.status = 'Running'
    if (op === 'stop') info.status = 'Stopped'
  }
  for (const mode of ['wrong-ip', 'closed', 'offline-ack', 'retry', 'reopen']) {
    const input = new PassThrough()
    const events = []
    input.write(JSON.stringify(grant) + '\n')
    server.noAck = mode === 'offline-ack'
    await accountBrowser('receive', {
      base: inbox, home, input, source, fetcher, ctl, template, sshConfig: 'fixture',
      protect: async () => {}, proxy: async () => {}, quiesce: async () => {},
      online: async () => ({ connected: true, ip: mode === 'wrong-ip' ? '203.0.113.22' : grant.expectedIp }),
      desktop: async (op, file) => {
        if (op === 'restore') assert.deepEqual(await readFile(file), f.layer)
        return { status: 'installed' }
      },
      send(msg) {
        events.push(msg)
        if (msg.ready && msg.confirm && mode !== 'closed') input.write('displayed\n')
        else if (msg.ready || msg.delivery) input.end()
      },
    })
    assert.equal(info.status, 'Stopped')
    if (mode === 'wrong-ip') assert.equal(events.at(-1).error, 'ip')
    if (mode === 'closed') assert.equal(server.acknowledgements, 0)
    if (mode === 'offline-ack') assert.equal(events.at(-1).delivery, 'retryAck')
    if (mode === 'retry') assert.equal(events.at(-1).delivery, 'imported')
    if (mode === 'reopen') assert.equal(events.at(-1).confirm, undefined)
    assert.ok(!JSON.stringify(events).includes('private-yaml'))
  }
  assert.equal(server.acknowledgements, 2)
  assert.equal(server.claims.length, 1)
})

test('sender captures once before the browser and refuses wrong recipient or a running source VM', async t => {
  const f = await fixture(t)
  const { home, source, image, fetcher, server } = f
  const root = join(home, 'sender')
  await mkdir(root)
  const dir = browserHome(root, home)
  const info = { vmType: 'vz', arch: 'aarch64', cpus: 2, memory: 2 * 1024 ** 3, disk: 20 * 1024 ** 3,
    config: browserTemplate(template, image), status: 'Stopped' }
  const calls = []
  let stopped = true
  async function run(op, value) {
    const events = [], input = new PassThrough()
    input.write(JSON.stringify(value) + '\n')
    await accountBrowser(op, {
      base: root, home, input, source, fetcher, template, image: async () => image, sshConfig: 'test',
      ctl: async action => {
        if (action === 'create') {
          await mkdir(join(dir, 'ubuntu'))
          await writeFile(join(dir, 'ubuntu/lima.yaml'), 'test')
        }
        if (action === 'list') return JSON.stringify(info)
        if (action === 'start') info.status = 'Running'
        if (action === 'stop' && stopped) info.status = 'Stopped'
      },
      protect: async () => {}, proxy: async () => {}, quiesce: async () => {},
      online: async () => ({ connected: true, ip: grant.expectedIp }),
      desktop: async (action, path) => {
        calls.push(action)
        if (action === 'export-layer') await writeFile(path, f.layer)
        return { status: 'installed' }
      },
      send(msg) { events.push(msg); if (msg.ready) input.end() },
    })
    return events.at(-1)
  }
  assert.equal((await run('open', grant)).ready, 'test')
  assert.equal((await run('open', grant)).ready, 'test')
  assert.deepEqual(calls, ['capture', 'export-layer', 'browser', 'install', 'browser'])
  assert.equal((await run('send', { ...admin, recipient: admin.owner })).error, 'recipient')
  info.status = 'Running'
  stopped = false
  assert.equal((await run('send', admin)).error, 'stopping')
  assert.equal(server.state, null)
  stopped = true
  assert.equal((await run('send', admin)).delivery, 'ready')
  assert.equal(info.status, 'Stopped')
  assert.equal((await run('status', admin)).delivery, 'ready')
  assert.equal(await readFile(join(dir, '.duodian-browser'), 'utf8'), owner)
})
