import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile, appendFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { watchCallbackForwards } from './callback-forwards.mjs'

async function listen(port = 0) {
  const server = createServer()
  const ready = once(server, 'listening')
  server.listen(port, '127.0.0.1')
  await ready
  return server
}
const close = server => new Promise(resolve => server.close(resolve))
async function available(port) {
  try { await close(await listen(port)); return true }
  catch (error) { if (error.code === 'EADDRINUSE') return false; throw error }
}
async function waitFor(predicate) {
  for (let i = 0; i < 65; i++) {
    if (await predicate()) return
    await delay(100)
  }
  assert.fail('timed out waiting for listener change')
}

test('retries a live loopback route after contention and releases it on stop', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'duodian-callback-'))
  const blocker = await listen()
  const port = blocker.address().port
  const address = '127.0.0.1:' + port
  const journal = join(dir, 'ha.stdout.log')
  const pid = join(dir, 'ha.pid')
  const line = (type, protocol = 'tcp', hostAddr = address) => JSON.stringify({
    status: { portForward: { type, protocol, hostAddr, guestAddr: address } },
  }) + '\n'
  await writeFile(pid, String(process.pid))
  await writeFile(journal, line('forwarding'))
  const worker = watchCallbackForwards(dir)
  try {
    await delay(1900)
    await close(blocker)
    await waitFor(async () => !await available(port))
    // A UDP stop on the same numbered port must not tear down the TCP callback.
    await appendFile(journal, line('stopping', 'udp'))
    await delay(1650)
    assert.equal(await available(port), false)
    await appendFile(journal, line('stopping') + line('forwarding', 'tcp', '0.0.0.0:' + port))
    await waitFor(() => available(port))
    await delay(1700)
    assert.equal(await available(port), true)
  } finally {
    if (blocker.listening) await close(blocker)
    await writeFile(pid, '0')
    await worker
    await rm(dir, { recursive: true, force: true })
  }
})
