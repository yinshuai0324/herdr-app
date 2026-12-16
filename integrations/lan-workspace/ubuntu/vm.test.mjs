import { loginName } from './identity.mjs'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { once } from 'node:events'
import test from 'node:test'
import { directoryMapping, checkOverlap } from './directory-mappings.mjs'
import { boundedSetup, desktopKey, imageFor, maintainDesktop, mountsFor, projectFor, proxyStatus, readStatus, splitDirectory, template, vmDesktop, waitForFirewallInstall } from './vm.mjs'

async function statusFixture(t) {
  const home = await mkdtemp('/tmp/duodian-status-')
  t.after(() => rm(home, { recursive: true, force: true }))
  await mkdir(home + '/ubuntu')
  await writeFile(home + '/ubuntu/ha.pid', '1')
  await writeFile(home + '/ubuntu/ssh.config', 'Port 50001')
  return home
}

test('only status bar probes share SSH, scoped to VM, boot and reconnect', async t => {
  const home = await statusFixture(t)
  const other = await statusFixture(t)
  const key = (dir = home, args = ['display', '0']) => readStatus(dir, args, socket => socket)
  const first = await key()
  assert.ok(first.startsWith(home + '/status-'))
  assert.equal(await key(), first)
  assert.equal(await key(home, []), undefined)
  assert.notEqual(await key(other), first)
  assert.notEqual(await key(home, ['display', '2']), first)
  await writeFile(home + '/ubuntu/ssh.config', 'Port 50002')
  const second = await key()
  assert.notEqual(second, first)
  await rm(home + '/ubuntu/ha.pid')
  assert.equal(await key(), undefined)
  await writeFile(home + '/ubuntu/ha.pid', '2')
  assert.notEqual(await key(), second)
  await chmod(home, 0o755)
  assert.equal(await key(), undefined)
})

test('a stale display master falls back to fresh SSH without hiding command errors', async t => {
  const home = await statusFixture(t)
  const args = ['display', '0']
  const socket = await readStatus(home, args, s => s)
  const server = createServer()
  server.listen(socket)
  await once(server, 'listening')
  const calls = []
  try {
    const response = await readStatus(home, args, s => {
      calls.push(s)
      if (s) throw Object.assign(Error('timeout'), { name: 'AbortError' })
      return 'offline'
    })
    assert.equal(response, 'offline')
    assert.deepEqual(calls, [socket, undefined])
    await assert.rejects(readFile(socket), { code: 'ENOENT' })
  } finally { server.close() }
  let attempts = 0
  await assert.rejects(readStatus(home, args, () => { attempts++; throw Error('nft error') }), /nft error/)
  assert.equal(attempts, 1)
  await writeFile(socket, 'unrelated file')
  assert.equal(await readStatus(home, args, s => s), undefined)
  assert.equal(await readFile(socket, 'utf8'), 'unrelated file')
})

test('status reports verified egress only while the Ubuntu firewall lease is live', async () => {
  const snapshot = (ip, seconds) => ip + '\n' + JSON.stringify({ nftables: [{ set: {
    family: 'inet', table: 'duodian', name: 'online', type: 'ifname',
    elem: seconds == null ? [] : [{ elem: { val: 'duodian0', expires: seconds } }],
  } }] })
  assert.deepEqual(proxyStatus(snapshot('2001:db8::1', 13)), { connected: true, ip: '2001:db8::1' })
  assert.deepEqual(proxyStatus(snapshot('192.0.2.5', 0)), { connected: false, ip: '192.0.2.5' })
  assert.deepEqual(proxyStatus(snapshot('192.0.2.5', null)), { connected: false, ip: '192.0.2.5' })
  const error = '服务端配置需启用 DNS 并监听 127.0.0.1:1053。'
  assert.deepEqual(proxyStatus(snapshot('192.0.2.5', 0) + '\x1e' + error), { connected: false, ip: '192.0.2.5', error })
  assert.deepEqual(proxyStatus(snapshot('', 10)), { connected: false, ip: null })
  assert.throws(() => proxyStatus('192.0.2.5\n{"nftables":[]}'))
  assert.throws(() => proxyStatus(snapshot('invalid', 15)))
  const state = { ready: true, profileId: 'user' }
  const pending = 'desktop-auth\n' + snapshot('192.0.2.1', 30)
  let count = 0
  const enqueue = async () => { count++; throw Error('guest busy') }
  await maintainDesktop(snapshot('192.0.2.1', 30), 'user', state, enqueue)
  await maintainDesktop('desktop-auth\n' + snapshot('192.0.2.1', 0), 'user', state, enqueue)
  await maintainDesktop(pending, 'other', state, enqueue)
  await maintainDesktop(pending, 'user', { ...state, ready: false }, enqueue)
  assert.equal(count, 0)
  assert.equal((await maintainDesktop(pending, 'user', state, enqueue)).connected, true)
  assert.equal(count, 1)
})

test('a committed install survives a stuck SSH reply and temporarily unreachable guest', async () => {
  let closed = false, probes = 0
  const install = signal => new Promise(resolve => signal.addEventListener('abort', () => {
    closed = true
    resolve()
  }))
  const readRevision = async () => {
    if (++probes === 1) throw new Error('reconnecting')
    return probes === 2 ? 'previous' : 'current'
  }
  await waitForFirewallInstall(install, readRevision, 'current', { intervalMs: 1 })
  assert.equal(closed, true)
  assert.equal(probes, 3)
})

test('a lost SSH connection requires the matching guest receipt; genuine failures surface', async () => {
  const lost = async () => { throw Object.assign(new Error('SSH disconnected'), { exitCode: 255 }) }
  const quick = { intervalMs: 1, reconnectMs: 15 }
  let probes = 0
  await waitForFirewallInstall(lost, async () => ++probes === 2 ? 'current' : 'old', 'current', quick)
  await assert.rejects(waitForFirewallInstall(lost, async () => 'old', 'current', quick), /SSH disconnected/)
  await assert.rejects(waitForFirewallInstall(async () => {}, async () => '', 'current', quick), /尚未确认/)
  await assert.rejects(waitForFirewallInstall(async () => { throw new Error('unpack failed') },
    async () => '', 'current', quick), /unpack failed/)
})

test('an unconfirmed installation times out and releases its transport', async () => {
  let closed = false
  const install = signal => new Promise(resolve => signal.addEventListener('abort', () => {
    closed = true
    resolve()
  }))
  await assert.rejects(waitForFirewallInstall(install, async () => 'old', 'current',
    { timeoutMs: 30, intervalMs: 2 }), { exitCode: 124 })
  assert.equal(closed, true)
})

test('proxy setup distinguishes a stuck command, a busy lock and success', async () => {
  assert.equal(await boundedSetup('/bin/sh', ['-c', 'sleep 30 & wait'], process.env, 100), 124)
  assert.equal(await boundedSetup('/bin/sh', ['-c', 'exit 75'], process.env), 75)
  assert.equal(await boundedSetup('/usr/bin/true', [], process.env), 0)
})

test('Apple Silicon uses the Singapore image on OSS and Intel uses the amd64 Minimal image', async () => {
  const images = JSON.parse(await readFile(new URL('./images.json', import.meta.url)))
  const arm = imageFor(images, 'arm64')
  assert.equal(new URL(arm.url).hostname, 'app-build-apk.oss-cn-shenzhen.aliyuncs.com')
  assert.match(new URL(arm.url).pathname, /\/duodian-ubuntu-24\.04\.qcow2$/)
  assert.equal(arm.checksumUrl, arm.url + '.sha256')
  assert.match(imageFor(images, 'x64').url, /\/ubuntu-24\.04-minimal-cloudimg-amd64\.img$/)
  assert.throws(() => imageFor({}, 'arm64'))
  assert.throws(() => imageFor({ arm64: { url: arm.url, sha256: '' } }, 'arm64'))
})

test('first boot shares no host files and needs no apt downloads before proxy setup', () => {
  const config = template({ sha256: 'a'.repeat(64) }, '/private/tmp/guest.img', [], 'alex_2')
  assert.deepEqual(config.user, { name: 'alex_2', home: '/home/alex_2' })
  assert.deepEqual(config.mounts, [])
  assert.equal(config.base, undefined)
  assert.equal(config.provision[0].skipDefaultDependencyResolution, true)
  assert.equal(config.containerd.user || config.containerd.system, false)
  assert.equal(config.ssh.loadDotSSHPubKeys, false)
  assert.equal(config.ssh.localPort, 51007)
  assert.equal(template({ sha256: 'a'.repeat(64) }, '/disk', [], 'alex_2', 51123).ssh.localPort, 51123)
})

test('nested projects reuse one export; different folders with the same name stay distinct', () => {
  const mounts = mountsFor(['/a/demo/lib', '/b/demo', '/a/demo'])
  assert.equal(mounts.length, 2)
  assert.notEqual(mounts[0].mountPoint, mounts[1].mountPoint)
  assert.ok(mounts.every(m => m.writable && m.mountPoint.endsWith('/demo')))
})

test('adding a parent keeps existing workspace paths and a sibling gets its own share', () => {
  const child = '/dev/projects/工具'
  const parent = '/dev/projects'
  const original = projectFor(child, [])
  const roots = [parent, child]
  assert.deepEqual(projectFor(child, roots), original)
  assert.equal(projectFor(child + '/src', roots).cwd, original.cwd + '/src')
  assert.equal(projectFor(parent + '/new', roots).mount.location, parent)
  assert.equal(projectFor(parent + '-other', roots).mount.location, parent + '-other')
})

test('terminal splits follow the live subdirectory in either direction, including nested shares', () => {
  const project = '/dev/我的 项目'
  const roots = ['/dev', project]
  const guest = projectFor(project, roots).cwd
  const child = "/src/a'b"
  assert.equal(splitDirectory(roots, 'guest', guest + child, 'host').cwd, project + child)
  assert.equal(splitDirectory(roots, 'host', project + child, 'guest').cwd, guest + child)
  assert.equal(splitDirectory(roots, 'guest', guest + child, 'guest').cwd, guest + child)
  assert.equal(splitDirectory(roots, 'guest', '/etc', 'guest').cwd, '/etc')
  assert.equal(splitDirectory(roots, 'guest', guest + '-other', 'host').cwd, '')
  assert.equal(splitDirectory(roots, 'host', '/developer', 'guest').cwd, '')
})

test('Ubuntu logins use unprivileged Linux account names', () => {
  assert.equal(loginName('alex_2'), 'alex_2')
  for (const invalid of [undefined, '', ' alex ', 'alex\n', 'root', '小点', '-ali', 'A', 'a'.repeat(33), 'a b', 'a@b', 'a\nb', '$(id)', '`id`', '\\u']) {
    assert.throws(() => loginName(invalid), /Ubuntu 用户名/)
  }
})

test('quota badges show remaining 5-hour and 7-day limits and omit unreported windows', async () => {
  const { usageBadge } = await import('./agent-usage.mjs')
  const now = 1780000000
  const snapshot = { observed: now, windows: {
    week: { percent: 0, resetsAt: now + 10 }, fiveHour: { percent: 17.5, resetsAt: now + 20 },
  } }
  const both = usageBadge('Claude', '虚拟环境', snapshot, now)
  assert.equal(both.provider, 'claude')
  assert.equal(both.label, '5 小时剩余 82.5% 7 天剩余 100%')
  assert.equal(usageBadge('Codex', '本机', snapshot, now + 10).label, '5 小时剩余 82.5%')
  const weekly = { observed: now, windows: { week: { percent: 100, resetsAt: now + 20 } } }
  assert.equal(usageBadge('Codex', '本机', weekly, now).label, '7 天剩余 0%')
  assert.equal(usageBadge('Claude', '虚拟环境', null, now), null)
  assert.equal(usageBadge('Codex', '本机', snapshot, now + 20), null)
  assert.equal(usageBadge('Claude', '虚拟环境', { observed: now, windows: { week: {} } }, now), null)
})

test('directory mappings use the guest login home, keep external volumes distinct, and translate split paths', () => {
  const mapping = path => directoryMapping(path, 'guest', '/Users/mac')
  const a = mapping('/Users/mac/a/b')
  const volume = mapping('/Volumes/disk/b')
  assert.equal(a.mountPoint, '/home/guest/a/b')
  assert.equal(volume.guestPath, '~/Mac/Volumes/disk/b')
  assert.doesNotThrow(() => checkOverlap([a], a))
  assert.doesNotThrow(() => checkOverlap([a], volume))
  for (const path of ['/Users/mac/a', '/Users/mac/a/b/c']) {
    assert.throws(() => checkOverlap([a], mapping(path)), /重叠/)
  }
  assert.throws(() => checkOverlap([volume], mapping('/Users/mac/Mac/Volumes/disk/b')), /重叠/)
  for (const path of ['/', '/Users', '/Users/mac', '../a']) assert.throws(() => mapping(path))
  assert.equal(splitDirectory([], 'guest', a.mountPoint + '/src', 'host', [a]).cwd, '/Users/mac/a/b/src')
  assert.equal(splitDirectory([], 'host', a.location + '/src', 'guest', [a]).cwd, '/home/guest/a/b/src')
})

test('desktop status and viewing never invoke the privileged installer', async () => {
  const calls = []
  const options = {
    state: { profileId: 'a', ready: true }, owner: 'a', script: 'code', sshConfig: 'local-config',
    online: async () => false,
    control: async args => {
      calls.push(args)
      return { status: '{"status":"missing"}', install: '{"status":"installing","message":"下载中"}',
        open: 'ready' }[args.at(-1)]
    },
  }
  await assert.rejects(vmDesktop('open', { ...options, owner: 'b' }), /当前账号/)
  await assert.rejects(vmDesktop('open', { ...options, state: { profileId: 'a' } }), /未就绪/)
  await assert.rejects(vmDesktop('install', options), /代理/)
  await assert.rejects(vmDesktop('install-worker', options), /未知/)
  assert.deepEqual(calls, [])
  assert.deepEqual(await vmDesktop('status', options), { status: 'missing' })
  assert.deepEqual(await vmDesktop('open', options), { status: 'ready', sshConfig: 'local-config' })
  assert.deepEqual(await vmDesktop('stop', options), { status: 'done' })
  assert.deepEqual(await vmDesktop('install', { ...options, online: async () => true }),
    { status: 'installing', message: '下载中' })
  assert.deepEqual(calls.map(args => [args[0], args.at(-1)]), [
    ['/usr/bin/python3', 'status'], ['/usr/bin/python3', 'open'], ['sudo', 'install'],
  ])
  await assert.rejects(vmDesktop('open', { ...options, control: async () => 'missing' }), /未能打开/)
  await assert.rejects(vmDesktop('status', { ...options, control: async () => '{}' }), /无法读取/)
})

test('post-update Cindy startup requires the active online VM, never an installer or viewer', async () => {
  const options = {
    state: { ready: true, profileId: 'alice' }, owner: 'alice', script: 'guest', sshConfig: 'unused',
    online: async () => true, control: () => assert.fail('unexpected guest command'),
  }
  await assert.rejects(vmDesktop('start-cindy', { ...options, owner: 'bob' }), /当前账号/)
  await assert.rejects(vmDesktop('start-cindy', { ...options, online: async () => false }), /代理/)
  const key = Buffer.from('a'.repeat(64))
  const replies = ['skipped', 'unlock-keyring', 'ready']
  const control = async (args, input) => {
    assert.deepEqual(args, ['/usr/bin/python3', '-I', '-c', 'guest', 'start-cindy'])
    assert.equal(input, replies.length === 1 ? key : undefined)
    return replies.shift()
  }
  assert.deepEqual(await vmDesktop('start-cindy', { ...options, control }), { status: 'skipped' })
  const keyring = create => { assert.equal(create, false); return key }
  assert.deepEqual(await vmDesktop('start-cindy', { ...options, control, keyring }), { status: 'ready' })
  assert.equal(replies.length, 0)
  assert.ok(key.every(byte => byte === 0))
})

test('Cindy removal uses the current VM offline and reports only known installed editions', async () => {
  const options = {
    owner: 'alice', state: { guestUsername: 'alice', ready: true }, script: 'source',
    online: () => assert.fail('removing a local package needs no proxy'),
    control: async args => {
      assert.deepEqual(args, ['sudo', '-n', '/usr/bin/python3', '-I', '-c', 'source', 'uninstall-cindy'])
      return JSON.stringify({ status: 'installed', cindy: { status: 'uninstalling' } })
    },
  }
  assert.equal((await vmDesktop('uninstall-cindy', options)).cindy.status, 'uninstalling')
  await assert.rejects(vmDesktop('uninstall-cindy', { ...options, owner: 'bob' }), /当前账号/)
  await assert.rejects(vmDesktop('cindy-remove-worker', options), /未知/)
  for (const edition of ['global', 'cn', 'other']) {
    const control = async () => JSON.stringify({ status: 'installed', cindy: { status: 'installed', edition } })
    const result = await vmDesktop('status', { ...options, control })
    assert.equal(result.cindy.edition, edition === 'other' ? undefined : edition)
  }
})

test('Cindy accepts only explicit edition installs with a ready account and a verified proxy', async () => {
  const calls = []
  const options = {
    owner: 'alice', state: { profileId: 'alice', ready: true }, script: 'source',
    online: async () => false,
    control: async args => {
      calls.push([args[0], args.at(-1)])
      return JSON.stringify({ status: 'installed', cindy: { status: 'installing', message: '正在下载国际版 · 32%' } })
    },
  }
  for (const operation of ['install-cindy-global', 'install-cindy-cn', 'update-cindy']) {
    await assert.rejects(vmDesktop(operation, options), /代理/)
    await assert.rejects(vmDesktop(operation, { ...options, owner: 'bob' }), /当前账号/)
  }
  for (const operation of ['install-cindy-unknown', 'cindy-worker-cn', 'repair-auth', 'cindy-update-cn', 'https://example.org/a.deb']) {
    await assert.rejects(vmDesktop(operation, options), /未知/)
  }
  assert.deepEqual(calls, [])
  const online = { ...options, online: async () => true }
  for (const operation of ['install-cindy-global', 'install-cindy-cn', 'update-cindy', 'status']) {
    const result = await vmDesktop(operation, online)
    assert.equal(result.status, 'installed')
    assert.equal(result.cindy.message, '正在下载国际版 · 32%')
  }
  assert.deepEqual(calls, [['sudo', 'install-cindy-global'], ['sudo', 'install-cindy-cn'], ['sudo', 'update-cindy'], ['/usr/bin/python3', 'status']])
  await assert.rejects(vmDesktop('install-cindy-cn', { ...online, control: async () => '{"status":"installed"}' }), /状态/)
})

test('disconnecting a legacy viewer never sends a guest command and reopening reuses the desktop', async () => {
  const operations = []
  const options = {
    owner: 'alice', state: { ready: true, profileId: 'alice' }, script: 'code', sshConfig: 'config',
    control: async args => { operations.push(args.at(-1)); return 'ready' },
  }
  const original = await vmDesktop('open', options)
  await vmDesktop('stop', options)
  assert.deepEqual(await vmDesktop('open', options), original)
  assert.deepEqual(operations, ['open', 'open'])
})

test('desktop keys are scoped to the account and never replaced on a failed lookup', () => {
  const keys = new Map()
  const invoke = (file, [action, id], { input }) => {
    assert.equal(file, '/app/runtime/keychain')
    assert.match(id, /^[0-9a-f]{64}$/)
    if (action === 'get') return keys.has(id) ? { status: 0, stdout: keys.get(id) } : { status: 3 }
    assert.equal(action, 'save')
    assert.equal(keys.has(id), false)
    assert.match(input.toString(), /^[0-9a-f]{64}$/)
    keys.set(id, Buffer.from(input))
    return { status: 0 }
  }
  const read = (user, create) => desktopKey('/app/accounts/a', user, create, invoke)
  const key = read('a', true)
  assert.ok(read('a', false).equals(key))
  assert.ok(read('a', true).equals(key))
  assert.throws(() => read('b', false), /缺少/)
  assert.equal(keys.size, 1)
  assert.ok(!read('b', true).equals(key))
  for (const failure of [{status: 1}, {status: 0, stdout: Buffer.from('corrupt')}]) {
    let count = 0
    assert.throws(() => desktopKey('/app', 'a', true, () => { count++; return failure }), /无法读取/)
    assert.equal(count, 1)
  }
})

test('only a desktop open challenge receives keychain data via stdin, cleared even on errors', async () => {
  for (const create of [true, false]) {
    const key = Buffer.from('a'.repeat(64))
    let calls = 0
    const opening = vmDesktop('open', {
      owner: 'a', state: { profileId: 'a', ready: true }, script: 'code', sshConfig: 'config',
      keyring: requested => { assert.equal(requested, create); return key },
      control: async (args, input) => {
        assert.deepEqual(args, ['/usr/bin/python3', '-I', '-c', 'code', 'open'])
        if (++calls === 1) {
          assert.equal(input, undefined)
          return create ? 'create-keyring\n' : 'unlock-keyring\n'
        }
        assert.equal(input, key)
        if (!create) throw Error('locked')
        return 'ready'
      },
    })
    if (create) assert.equal((await opening).status, 'ready')
    else await assert.rejects(opening, /locked/)
    assert.equal(calls, 2)
    assert.ok(key.every(byte => byte === 0))
  }
})
