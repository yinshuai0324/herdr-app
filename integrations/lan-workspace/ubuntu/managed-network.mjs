import { createHash } from 'node:crypto'

const digest = fields => createHash('sha256').update(JSON.stringify(fields)).digest('hex')
export const accountFingerprint = ({ username, token }) => digest([username, token])

// Called under the instance lock. Only a fingerprint goes into the VM's receipt.
export async function configureAccount(account, { receipt, ensure, apply, migrateReceipt }, addresses = {}) {
  const { username, token, proxyYaml } = account ?? {}
  if (![username, token].every(v => typeof v === 'string' && v.trim()) || typeof proxyYaml !== 'string' ||
      Buffer.byteLength(proxyYaml) > 4 * 1024 * 1024) {
    throw new Error('登录服务返回的用户信息或代理配置不完整。')
  }
  const expectedIp = account.expectedIp ?? null
  const nodes = Object.keys(addresses).sort().map(host => [host, [...new Set(addresses[host])].sort()])
  const fingerprint = digest([username, expectedIp, proxyYaml, nodes])
  const stored = await receipt()
  // Upgrade matching receipts from clients that included the rotating login token.
  const legacy = stored && stored !== fingerprint &&
    stored === digest([accountFingerprint(account), expectedIp, proxyYaml, addresses])
  if (stored === fingerprint || legacy) {
    try { await ensure() } catch {
      return apply(fingerprint, Buffer.from(proxyYaml))
    }
    if (legacy) await migrateReceipt(stored, fingerprint)
    return
  }
  await apply(fingerprint, Buffer.from(proxyYaml))
}

export async function readAccount(stream) {
  const chunks = []
  let bytes = 0
  for await (const chunk of stream) {
    bytes += chunk.length
    // JSON escaping may expand the UTF-8 payload.
    if (bytes > 25 * 1024 * 1024) throw new Error('登录响应过大。')
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks)) }
  catch { throw new Error('无法读取登录信息。') }
}
