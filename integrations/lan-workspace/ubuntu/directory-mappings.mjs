import { createHash } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { ensureProject } from './live-share.mjs'

function contains(parent, child) {
  return parent === child || child.startsWith(parent + '/')
}

export function directoryMapping(location, username, home = homedir()) {
  if (!isAbsolute(location) || resolve(location) !== location || location === '/' ||
      location === home || contains(location, home)) throw Error('请选择一个具体的 Mac 文件夹。')
  if (!/^[a-z_][a-z0-9_-]*$/.test(username)) throw Error('虚拟机用户名无效。')
  const subdir = contains(home, location) ? relative(home, location) : join('Mac', location.slice(1))
  return { location, guestPath: '~/' + subdir, mountPoint: join('/home', username, subdir),
    tag: 'duodian-map-' + createHash('sha256').update(location).digest('hex').slice(0, 24) }
}

export function checkOverlap(existing, next) {
  for (const m of existing) {
    if (m.location !== next.location &&
      (contains(m.mountPoint, next.mountPoint) || contains(next.mountPoint, m.mountPoint))) {
      throw Error('目标路径与已有映射重叠：' + m.guestPath)
    }
  }
}

// All target operations run as the guest login user. Walk below the real home
// without following links. Only unmount an SSHFS volume bearing this share's tag.
const targetScript = `import os, pathlib, re, subprocess, sys
op, target, tag = sys.argv[1:]
home = pathlib.Path.home()
parts = pathlib.Path(target).relative_to(home).parts
if not parts or '..' in parts or home.resolve() != home:
    sys.exit('虚拟机目标路径无效。')
def unescape(value):
    return re.sub(rb'\\\\([0-7]{3})', lambda m: bytes([int(m[1], 8)]), value)
mounts = {}
with open('/proc/self/mountinfo', 'rb') as f:
    for line in f:
        before, after = line.split(b' - ', 1)
        kind, source = after.split()[:2]
        mounts[os.fsdecode(unescape(before.split()[4]))] = (kind, unescape(source))
path = home
fd = os.open(home, os.O_DIRECTORY | os.O_NOFOLLOW)
for part in parts:
    path = path / part
    mounted = mounts.get(str(path))
    if mounted:
        if str(path) != target or mounted != (b'fuse.sshfs', os.fsencode(tag)):
            if op == 'remove': print('absent'); sys.exit(0)
            sys.exit('目标路径已被其他挂载占用。')
        if op == 'remove':
            if subprocess.run(['fusermount3', '-u', '--', target]).returncode:
                sys.exit('目录正在使用或无法卸载，请退出该目录后重试。')
        print('mounted')
        sys.exit(0)
    if op == 'prepare':
        try: os.mkdir(part, mode=0o700, dir_fd=fd)
        except FileExistsError: pass
    try: child = os.open(part, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
    except FileNotFoundError: print('absent'); sys.exit(0)
    except NotADirectoryError:
        if op == 'remove': print('absent'); sys.exit(0)
        sys.exit('目标路径包含文件或符号链接，请先处理冲突。')
    os.close(fd)
    fd = child
if op == 'prepare' and os.listdir(fd):
    sys.exit('虚拟机目标目录非空，无法挂载。')
print('absent')`

export const mappingTarget = async (mount, guest, op) =>
  (await guest(['python3', '-c', targetScript, op, mount.mountPoint, mount.tag])).trim()

export async function mountDirectory(mount, guest, env) {
  if (await realpath(mount.location).catch(() => '') !== mount.location ||
      !(await stat(mount.location)).isDirectory()) throw Error('Mac 文件夹不可用：' + mount.location)
  await mappingTarget(mount, guest, 'prepare')
  await ensureProject(mount, mount.mountPoint, guest, env)
}
