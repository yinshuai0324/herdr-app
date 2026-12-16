import assert from 'node:assert/strict'
import test from 'node:test'
import { guest, sessionID } from './mobile-relay.mjs'

const vm = '/profiles/runtime/release-0.1.70/ubuntu'
const config = { vm: vm + '/vm.mjs', node: vm + '/node-runtime/bin/node', profile:'/profiles/accounts/alice' }
const term = { state:'live', address:'t1', created_ms:123,
  argv:[config.node, config.vm, config.profile, 'shell', ''], labels:{} }

test('only attached-account guest shells, including earlier installed releases', () => {
  assert.equal(guest(term,config), true)
  assert.equal(guest({...term, argv:term.argv.map(s=>s.replace('0.1.70','0.1.61'))},config),true)
  assert.equal(guest({...term, argv:term.argv.map(s=>s.replace('/profiles/runtime/','/tmp/'))},config),false)
  assert.equal(guest({...term, argv:term.argv.map(s=>s.replace('alice','bob'))},config),false)
  assert.equal(guest({...term, state:'exited'},config),false)
  const split = [...term.argv.slice(0,3), 'split-shell','','guest','t1','guest']
  assert.equal(guest({...term, argv:split},config),true)
  assert.equal(guest({...term, argv:[...split.slice(0,7),'host']},config),false)
  assert.equal(guest({...term, labels:{'herdr.local-split':'1'}},config),false)
  assert.equal(guest({...term, argv:['/bin/zsh','-l']},config),false)
})

test('session UUID survives reconnection and distinguishes reused terminal addresses', () => {
  const id = sessionID('device1','core1',term)
  assert.match(id,/^[\da-f]{8}-[\da-f]{4}-8[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/)
  assert.equal(id,sessionID('device1','core1',{...term,title:'renamed'}))
  assert.notEqual(id,sessionID('device2','core1',term))
  assert.notEqual(id,sessionID('device1','core2',term))
  assert.notEqual(id,sessionID('device1','core1',{...term,created_ms:456}))
})

test('the VM settings command enables only the active profile and revokes access', async () => {
  const { mkdtemp, mkdir, writeFile, readFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const { spawnSync } = await import('node:child_process')
  const base = await mkdtemp(join(tmpdir(),'duodian-relay-settings-'))
  try {
    await mkdir(join(base,'ubuntu'))
    await writeFile(join(base,'ubuntu/accounts.json'), JSON.stringify({ active:'alice' }))
    for (const owner of ['alice','bob']) {
      const profile = join(base,'accounts',owner)
      await mkdir(join(profile,'ubuntu'),{ recursive:true })
      await writeFile(join(profile,'ubuntu/state.json'), JSON.stringify({ profileId:owner }))
      const command = action => spawnSync(process.execPath,[fileURLToPath(new URL('./vm.mjs',import.meta.url)),profile,'mobile-access',action])
      const preference = join(profile,'ubuntu/mobile-access')
      assert.equal(command('enable').status,owner === 'alice' ? 0 : 1)
      if (owner === 'alice') {
        assert.equal(JSON.parse(await readFile(preference)),'alice')
        assert.equal(command('disable').status,0)
      }
      await assert.rejects(readFile(preference),{code:'ENOENT'})
    }
  } finally { await rm(base,{ recursive:true, force:true }) }
})
