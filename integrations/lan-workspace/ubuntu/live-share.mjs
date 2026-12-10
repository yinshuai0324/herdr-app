// One SFTP stream per selected Mac directory. The guest connects over Lima's
// existing SSH transport; neither end listens on a network port.
import { fork, spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const script = fileURLToPath(import.meta.url)
const here = dirname(script)
const clientDir = '.local/share/duodian/sshfs-3.7.3-1.1build3'
const fsName = mount => 'duodian-' + mount.mountPoint.split('/')[2]

// findmnt matches the exact mount point; an ordinary directory on the guest
// disk must never be mistaken for the host project.
const probeScript = `set -eu
if ! type=$(findmnt -n -M "$1" -o FSTYPE); then printf missing; exit 0; fi
case "$type" in
  virtiofs) ;;
  fuse.sshfs) test "$(findmnt -n -M "$1" -o SOURCE)" = "$3" || exit 1 ;;
  *) exit 1 ;;
esac
if ! timeout 5 test -d "$2" || ! timeout 5 test -w "$2"; then
  echo '项目挂载无法读写，请检查 Mac 文件夹是否可用。' >&2; exit 1
fi
printf ready`

async function guestClient(guest) {
  const find = 'if command -v sshfs >/dev/null; then command -v sshfs; elif test -x "$HOME/$1/usr/bin/sshfs"; then printf %s "$HOME/$1/usr/bin/sshfs"; fi'
  const path = (await guest(['sh', '-ec', find, 'sh', clientDir])).trim()
  if (path) return path
  const install = `set -eu
dir="$HOME/$1"
mkdir -p "$(dirname "$dir")"
tmp=$(mktemp -d "$dir.XXXXXXXX")
trap 'rm -rf -- "$tmp"' EXIT
dpkg-deb -x - "$tmp"
"$tmp/usr/bin/sshfs" --version >/dev/null
mv -T "$tmp" "$dir"
printf %s "$dir/usr/bin/sshfs"`
  return (await guest(['sh', '-ec', install, 'sh', clientDir], await readFile(join(here, 'sshfs.deb')))).trim()
}

export async function ensureProject(mount, cwd, guest, env) {
  const tag = mount.tag ?? fsName(mount)
  const check = () => guest(['sh', '-ec', probeScript, 'sh', mount.mountPoint, cwd, tag])
  if (await check() === 'ready') return
  const client = await guestClient(guest)
  // Home mappings have already been prepared as the unprivileged guest user.
  if (!mount.tag) await guest(['sh', '-ec', `set -eu
sudo -n mkdir -p -- "$1"
test ! -L "$1"
if test -n "$(sudo -n ls -A -- "$1")"; then echo '虚拟机中的挂载点非空。' >&2; exit 1; fi
sudo -n chown "$(id -u):$(id -g)" -- "$1"`, 'sh', mount.mountPoint])

  const worker = fork(script, [mount.location, mount.mountPoint, client, tag], {
    detached: true, env, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  let failure
  worker.on('error', err => { failure = err })
  worker.on('message', error => { failure = Error(String(error)) })
  worker.on('exit', () => { failure ??= Error('项目文件共享连接已关闭。') })
  try {
    const deadline = Date.now() + 20000
    while (Date.now() < deadline) {
      if (failure) throw failure
      if (await check() === 'ready') {
        await new Promise((resolve, reject) => worker.send('mounted', err => err ? reject(err) : resolve()))
        worker.unref()
        return
      }
      await delay(150)
    }
    throw Error('连接项目文件夹超时，请重试。')
  } catch (err) {
    worker.kill('SIGTERM')
    throw err
  }
}

function bridge([folder, target, client, tag]) {
  const server = spawn('/usr/bin/sandbox-exec', ['-D', 'PROJECT=' + folder, '-f', join(here, 'project-sftp.sb'),
    '/usr/libexec/sftp-server', '-e', '-d', '.'], { cwd: folder, env: { PATH: '/usr/bin:/bin', LANG: 'C' } })
  const session = spawn(join(here, 'lima/bin/limactl'), ['shell', '--workdir=/', 'ubuntu', client, '-f',
    '-o', 'passive,auto_unmount,default_permissions,dcache_timeout=1,fsname=' + tag, ':.', target])
  let attached = false, ended = false, diagnostic = ''
  function stop(error) {
    if (ended) return
    ended = true
    if (error && process.connected) process.send?.(error)
    server.kill()
    session.kill()
    if (process.connected) process.disconnect()
  }
  for (const child of [server, session]) {
    child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-800) })
    child.stdin.on('error', () => {})
    child.once('error', error => stop(error.message))
    child.once('exit', () => stop(diagnostic.trim() || '无法建立项目文件共享。'))
  }
  server.stdout.pipe(session.stdin)
  session.stdout.pipe(server.stdin)
  process.on('message', message => {
    if (message === 'mounted') { attached = true; if (process.connected) process.disconnect() }
  })
  process.on('disconnect', () => { if (!attached) stop() })
  process.on('SIGTERM', () => stop())
}

if (process.argv[1] === script && process.send) bridge(process.argv.slice(2))
