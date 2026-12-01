import { createHash, randomBytes } from 'node:crypto'
import { quoteShell, workspaceTerminalCommand } from './shell.mjs'
import { runRemote } from './ssh.mjs'

const release = '0.1.22'
const architectures = {
  arm64: ['aarch64', '90798daadefa8d126b90ef0bcdbe9c7dda9c6cfbf011a247065ab5da348f350e'],
  x86_64: ['x86_64', '35144041969e870ddb4edcd2fd08fd26dfe5cee7d18e6b48adb276f90a48aa19'],
}

const sh = script => `/bin/sh -c ${quoteShell(script)}`

async function installCore(client, architecture, signal) {
  if (!Object.hasOwn(architectures, architecture)) throw new Error('远端 Mac 的架构没有可用的 Herdr Core。')
  const build = architectures[architecture]
  const [target, checksum] = build
  const response = await fetch(`https://releases.herdr.dev/core/${release}/herdr-core-macos-${target}.tar.gz`, {
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
  })
  if (!response.ok) throw new Error('无法下载官方 Herdr Core。')
  const archive = Buffer.from(await response.arrayBuffer())
  if (createHash('sha256').update(archive).digest('hex') !== checksum) {
    throw new Error('官方 Herdr Core 安装包的校验失败。')
  }
  const result = await runRemote(client, sh(`set -eu
umask 077
tmp=$(/usr/bin/mktemp -d /private/tmp/duodian-hc.XXXXXXXXXX)
trap '/bin/rm -rf -- "$tmp"' EXIT
/bin/cat > "$tmp/core.tar.gz"
/usr/bin/tar -xzf "$tmp/core.tar.gz" -C "$tmp"
source="$tmp/Herdr Core.app/Contents/MacOS/herdr-core"
destination="$HOME/.local/bin/herdr-core"
/bin/mkdir -p "$HOME/.local/bin"
"$source" --hc-install-bundle "$source" "$destination"`), { stdin: archive, timeout: 90_000, signal })
  if (result.code !== 0) throw new Error('无法在远端账号下安装官方 Herdr Core。')
}

async function findCore(client, signal) {
  const result = await runRemote(client, sh(`for candidate in "$HOME/.local/bin/herdr-core" "$(command -v herdr-core)" "$(command -v hc)"; do
  if [ -x "$candidate" ]; then
    version=$("$candidate" --version 2>/dev/null) || continue
    printf '\\nHERDR_CORE %s\\n%s\\n' "$candidate" "$version"
  fi
done`), { signal })
  if (result.code !== 0) return null
  for (const match of result.stdout.matchAll(/(?:^|\n)HERDR_CORE (\/[^\r\n]+)\nhc (\d+)\.(\d+)\.(\d+)(?=\n|$)/g)) {
    if (Number(match[2]) > 0 || Number(match[3]) > 1 || (Number(match[3]) === 1 && Number(match[4]) >= 22)) return match[1]
  }
  return null
}

function parseMessage(output) {
  const line = output.split('\n').findLast(value => value.startsWith('{'))
  try { return JSON.parse(line) } catch { return null }
}

export class RemoteHcTerminal {
  constructor({ id = randomBytes(10).toString('hex'), core = null, resume = false } = {}) {
    this.name = `duodian-${id}`
    this.core = core
    this.resume = resume
    this.address = null
  }

  command(args) {
    return sh(`unset HC_SOCKET
export HC_SESSION=duodian
exec ${[this.core, ...args].map(quoteShell).join(' ')}`)
  }

  async #json(client, args, signal) {
    const result = await runRemote(client, this.command(args), { signal })
    const parsed = parseMessage(result.stdout) ?? parseMessage(result.stderr)
    if (result.code === 0 && parsed) return parsed
    if (parsed?.error?.kind === 'not_found') return null
    throw new Error(parsed?.error?.message ?? '远端 Herdr Core 命令失败。')
  }

  async open(client, architecture, path, argv, signal, announce, startup = 'true') {
    if (!this.core) {
      this.core = await findCore(client, signal)
      if (!this.core) {
        announce('正在为远端账号安装官方 Herdr Core…')
        await installCore(client, architecture, signal)
        this.core = await findCore(client, signal)
        if (!this.core) throw new Error('找不到已安装的远端 Herdr Core。')
      }
    }
    // The name is stable even if the first run reaches hc just before SSH
    // drops, so a later attempt finds that terminal before starting anything.
    let record = await this.get(client, signal)
    if (!record && !this.address && !this.resume) {
      record = await this.#json(client, [
        'run', '--json', '--bg', '--no-parent', '--no-notify', '--outlive-parent',
        '--name', this.name, '--cwd', path, '--', '/bin/sh', '-c', workspaceTerminalCommand(startup, argv, path),
      ], signal)
    }
    if (!record?.address || (this.address && record.address !== this.address)) {
      throw Object.assign(new Error('远端原终端已不存在。'), { code: 'HC_TERMINAL_MISSING' })
    }
    this.address = record.address
    return record
  }

  get(client, signal) {
    return this.#json(client, ['get', '--json', this.name], signal)
  }

  attachCommand() {
    return this.command(['attach', '--history', '200', this.address])
  }

  async remove(client, kill) {
    if (!this.core) return
    if (kill) await this.#json(client, ['kill', '--json', this.name])
    await this.#json(client, ['rm', '--json', this.name])
  }
}
