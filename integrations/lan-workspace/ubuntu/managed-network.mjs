import { createHash } from 'node:crypto'

export const accountFingerprint = ({ username, token }) =>
  createHash('sha256').update(JSON.stringify([username, token])).digest('hex')

// Called under the instance lock. Only a fingerprint goes into the VM's receipt.
export async function configureAccount(account, { receipt, ensure, apply }, addresses = {}) {
  const { username, token, proxyYaml } = account ?? {}
  if (![username, token].every(v => typeof v === 'string' && v.trim()) || typeof proxyYaml !== 'string' ||
      Buffer.byteLength(proxyYaml) > 4 * 1024 * 1024) {
    throw new Error('登录服务返回的用户信息或代理配置不完整。')
  }
  const fingerprint = createHash('sha256').update(JSON.stringify([accountFingerprint(account), account.expectedIp ?? null, proxyYaml, addresses])).digest('hex')
  if (await receipt() === fingerprint) {
    try { await ensure(); return } catch { /* Repair missing guest configuration. */ }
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
