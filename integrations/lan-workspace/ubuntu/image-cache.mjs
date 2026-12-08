import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readlink, rename, rm, stat, symlink } from 'node:fs/promises'
import { basename, join } from 'node:path'

const digestPattern = /^[a-f0-9]{64}$/
const present = path => stat(path).then(() => true, e => { if (e.code === 'ENOENT') return false; throw e })

export async function matchesDigest(path, expected) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex') === expected
}

export function publishedDigest(text, name) {
  const match = /^([0-9a-f]{64})(?:[ \t]+\*?([^\r\n]+))?$/.exec(text.trim())
  if (!match || (match[2] && match[2] !== name)) throw Error('镜像校验文件无效，请联系管理员。')
  return match[1]
}

// The stable name is an atomic pointer. A partial download can never replace
// the last verified image, including if the process exits during publication.
export async function prepareImage({ source, cache, command, phase, refresh = false, download = true }) {
  const name = basename(new URL(source.url).pathname)
  const stable = join(cache, name)
  const link = await readlink(stable).catch(e => { if (e.code === 'ENOENT') return null; throw e })
  if (link && !/^[0-9a-f]{64}\.img$/.test(link)) throw Error('镜像缓存指向无效文件。')
  const local = digest => ({ sha256: digest, disk: join(cache, digest + '.img') })
  const cachedDigest = link?.slice(0, 64) ?? source.legacySha256 ?? source.sha256
  const previous = digestPattern.test(cachedDigest) ? local(cachedDigest) : null
  if (!refresh && previous && await present(previous.disk)) {
    if (!download || await matchesDigest(previous.disk, previous.sha256)) return previous
  }
  if (!download) throw Error('请重新下载镜像。')
  const opts = ['--fail', '--silent', '--show-error', '--location', '--proto', '=https', '--proto-redir', '=https',
    '--connect-timeout', '20', '--speed-time', '60', '--speed-limit', '1024', '--header', 'Cache-Control: no-cache']
  let digest = source.sha256, url = source.url, size = source.size
  if (source.checksumUrl) {
    const nonce = '?v=' + Date.now()
    let checksum
    try { checksum = await command('/usr/bin/curl', [...opts, '--max-time', '30', '--max-filesize', '1024', source.checksumUrl + nonce]) }
    catch (e) {
      if (!/\b404\b/.test(e.message)) throw Error('无法读取最新镜像校验文件。' + e.message)
      if (source.sha256) {
        // The first fixed-name release is independently pinned in the client.
        url += nonce
      } else throw Error('镜像校验文件尚未发布（404）。')
    }
    if (checksum !== undefined) {
      digest = publishedDigest(checksum, name)
      if (digest !== source.sha256) size = undefined
      url += nonce
    }
  }
  if (!digestPattern.test(digest)) throw Error('缺少有效的镜像 SHA-256。')
  const image = local(digest)
  const part = image.disk + '.part'
  if (refresh) await rm(part, { force: true })
  const report = async () => {
    const bytes = await stat(part).then(s => s.size, () => 0)
    const total = Number.isSafeInteger(size) && size > 0
    await phase('下载镜像 · ' + Math.floor(bytes / 1048576) + ' MiB' + (total ? ' / ' + Math.ceil(size / 1048576) + ' MiB' : ''),
      total ? Math.min(bytes / size, 1) : undefined, true)
  }
  await report()
  let pending
  const timer = setInterval(() => { pending ??= report().catch(() => {}).finally(() => { pending = undefined }) }, 800)
  try { await command('/usr/bin/curl', [...opts, '--continue-at', '-', '--output', part, url]) }
  finally { clearInterval(timer); await pending }
  await phase('正在校验镜像…')
  if (!await matchesDigest(part, digest)) {
    await rm(part, { force: true })
    throw Error('镜像校验失败，旧环境已保留。请检查服务器上的镜像与 .sha256 文件是否配套。')
  }
  await rename(part, image.disk)
  const temp = stable + '.new'
  await rm(temp, { force: true })
  await symlink(basename(image.disk), temp)
  await rename(temp, stable)
  if (previous && previous.disk !== image.disk) await rm(previous.disk, { force: true })
  return image
}
