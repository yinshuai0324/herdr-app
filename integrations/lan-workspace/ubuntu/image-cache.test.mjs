import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readlink, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { prepareImage, publishedDigest } from './image-cache.mjs'

const url = 'https://images.example/duodian-ubuntu-24.04.qcow2'
const name = 'duodian-ubuntu-24.04.qcow2'
const source = { url, checksumUrl: url + '.sha256' }
const hash = bytes => createHash('sha256').update(bytes).digest('hex')

test('refresh of the fixed URL replaces only verified bytes, including on a repeated download', async t => {
  const cache = await mkdtemp(join(tmpdir(), 'image-cache-'))
  t.after(() => rm(cache, { recursive: true, force: true }))
  let bytes = 'first', digest = hash(bytes), count = 0, interrupt = false
  const command = async (_, args) => {
    if (args.at(-1).startsWith(source.checksumUrl + '?')) return digest + '  ' + name + '\n'
    assert.ok(args.at(-1).startsWith(url + '?'))
    count++
    await writeFile(args[args.indexOf('--output') + 1], bytes)
    if (interrupt) throw Error('network disconnected')
  }
  const prepare = (refresh = false) => prepareImage({ source, cache, command, phase: async () => {}, refresh })
  const first = await prepare()
  assert.equal((await prepare()).disk, first.disk)
  assert.equal(count, 1)
  bytes = 'second'; digest = hash(bytes)
  interrupt = true
  await assert.rejects(prepare(true), /disconnected/)
  assert.equal(await readFile(join(cache, name), 'utf8'), 'first')
  interrupt = false; bytes = 'corrupt'
  await assert.rejects(prepare(true), /校验失败/)
  assert.equal(await readFile(first.disk, 'utf8'), 'first')
  bytes = 'second'
  const second = await prepare(true)
  assert.equal(await readlink(join(cache, name)), second.sha256 + '.img')
  assert.equal(await readFile(join(cache, name), 'utf8'), 'second')
  await assert.rejects(stat(first.disk), { code: 'ENOENT' })
  await prepare(true)
  assert.equal(count, 5)
})

test('reuses an installed legacy image offline but never reports it as a successful refresh', async t => {
  const cache = await mkdtemp(join(tmpdir(), 'image-legacy-'))
  t.after(() => rm(cache, { recursive: true, force: true }))
  const legacySha256 = hash('old')
  const path = join(cache, legacySha256 + '.img')
  await writeFile(path, 'old')
  const command = async () => { throw Error('HTTP 404') }
  const opts = { cache, source: { ...source, legacySha256 }, phase: async () => {}, command }
  assert.equal((await prepareImage(opts)).disk, path)
  await assert.rejects(prepareImage({ ...opts, refresh: true }), /404/)
  assert.equal(await readFile(path, 'utf8'), 'old')
  assert.throws(() => publishedDigest(hash('old') + '  different.qcow2', name), /无效/)
})

test('the bundled checksum accepts the first OSS release and rejects a changed object without its sidecar', async t => {
  const cache = await mkdtemp(join(tmpdir(), 'image-pinned-'))
  t.after(() => rm(cache, { recursive: true, force: true }))
  let bytes = 'shipped'
  const command = async (_, args) => {
    if (args.at(-1).includes('.sha256?')) throw Error('HTTP 404')
    assert.ok(args.at(-1).startsWith(url + '?'))
    await writeFile(args[args.indexOf('--output') + 1], bytes)
  }
  const opts = { cache, source: { ...source, sha256: hash(bytes) }, phase: async () => {}, command, refresh: true }
  await prepareImage(opts)
  bytes = 'replaced'
  await assert.rejects(prepareImage(opts), /校验失败/)
  assert.equal(await readFile(join(cache, name), 'utf8'), 'shipped')
})
