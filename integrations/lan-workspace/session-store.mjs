import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { quoteShell } from './shell.mjs'
import { runRemote } from './ssh.mjs'

const exec = promisify(execFile)
export const sessionId = id => typeof id === 'string' && /^[a-f0-9]{24}$/.test(id)

export async function projectKey(directory) {
  const { stdout } = await exec('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'])
  const uuid = /"IOPlatformUUID"\s*=\s*"([a-f0-9-]+)"/i.exec(stdout)?.[1]
  if (!uuid) throw new Error('无法识别这台 Mac，无法安全恢复共享目录。')
  return createHash('sha256').update(JSON.stringify([uuid, directory])).digest('hex')
}

function stateDir(project) {
  if (!/^[a-f0-9]{64}$/.test(project)) throw new Error('远端项目标识无效。')
  return `"$HOME/.local/state/duodian/lan/${project}"`
}

function file(project, id, ext = 'json') {
  if (!sessionId(id)) throw new Error('远端会话标识无效。')
  return `${stateDir(project)}/${id}.${ext}`
}

const sh = script => `/bin/sh -c ${quoteShell(script)}`

// Written by the shell itself, before it execs the user's program. The
// PID and its start time let discovery run even while the SMB volume is
// offline and hc is waiting on the process's working directory.
export function sessionStart(project, id) {
  return `(
    umask 077
    started=$(LC_ALL=C /bin/ps -o lstart= -p "$$")
    test -n "$started" &&
      printf '%s\\n%s\\n' "$$" "$started" > ${file(project, id, 'pid')}
  )`
}

export async function liveSessions(client, signal) {
  const result = await runRemote(client, sh(`set -eu
for mark in "$HOME"/.local/state/duodian/lan/*/*.pid; do
  test -f "$mark" && test ! -L "$mark" || continue
  { IFS= read -r pid && IFS= read -r started; } < "$mark" || continue
  case "$pid" in ''|*[!0-9]*) continue ;; esac
  test "$pid" -gt 1 && /bin/kill -0 "$pid" 2>/dev/null || continue
  current=$(LC_ALL=C /bin/ps -o lstart= -p "$pid") || continue
  if [ "$current" = "$started" ]; then
    parent=\${mark%/*}
    name=\${mark##*/}
    printf '%s %s\\n' "\${parent##*/}" "\${name%.pid}"
  fi
done`), { signal })
  if (result.code !== 0) throw new Error('无法检查远端会话记录。')
  return result.stdout.split('\n').map(line => line.split(' '))
    .filter(([project, id]) => /^[a-f0-9]{64}$/.test(project) && sessionId(id))
}

export async function readSession(client, project, id, signal) {
  const result = await runRemote(client, sh(`set -eu
file=${file(project, id)}
test -f "$file" && test ! -L "$file" || exit 3
test "$(/usr/bin/stat -f '%u:%Lp' "$file")" = "$(/usr/bin/id -u):600"
test "$(/usr/bin/stat -f '%z' "$file")" -le 8192
/bin/cat "$file"`), { signal })
  if (result.code === 3) return null
  if (result.code !== 0) throw new Error('无法读取远端会话记录。')
  let record
  try {
    record = JSON.parse(result.stdout)
  } catch {
    throw new Error('远端会话记录无效。')
  }
  if (record.session?.id !== id || !sessionId(record.session.group) || !sessionId(record.session.tab) ||
      typeof record.session.spaceName !== 'string' || typeof record.session.tabName !== 'string') {
    throw new Error('远端会话记录无效。')
  }
  return record
}

export async function saveSession(client, project, session, mount, signal) {
  const result = await runRemote(client, sh(`set -eu
umask 077
file=${file(project, session.id)}
dir="\${file%/*}"
/bin/mkdir -p "$dir"
tmp=$(/usr/bin/mktemp "$dir/.session.XXXXXXXX")
trap '/bin/rm -f -- "$tmp"' EXIT
/bin/cat > "$tmp"
/bin/ln "$tmp" "$file"`), { signal, stdin: JSON.stringify({ session, mount }) })
  if (result.code !== 0) throw new Error('无法保存远端会话记录。')
}

export async function forgetSession(client, project, id) {
  await runRemote(client, sh(`/bin/rm -f -- ${file(project, id)} ${file(project, id, 'pid')}`), { timeout: 5_000 })
}
