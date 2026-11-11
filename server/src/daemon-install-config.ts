const DAEMON_INSTALL_CONFIG_PREFIX = 'beecodeai_'

export interface DaemonInstallConfigPayload {
  serverUrl: string
  computerId: number
  enrollmentCode: string
}

export function encodeDaemonInstallConfig(input: {
  serverUrl: string
  computerId: number
  enrollmentCode: string
}): {
  serverUrl: string
  computerId: number
  daemonInstallConfig: string
} {
  const serverUrl = new URL(input.serverUrl).origin
  const computerId = input.computerId
  const json = JSON.stringify({
    serverUrl,
    computerId,
    enrollmentCode: input.enrollmentCode,
  })
  return {
    serverUrl,
    computerId,
    daemonInstallConfig: `${DAEMON_INSTALL_CONFIG_PREFIX}${Buffer.from(json).toString('base64url')}`,
  }
}

/** 只解析格式；是否属于当前 Server 由 enroll 同一份校验决定。 */
export function decodeDaemonInstallConfig(value: string): DaemonInstallConfigPayload | null {
  if (!value.startsWith(DAEMON_INSTALL_CONFIG_PREFIX)) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(
      Buffer.from(value.slice(DAEMON_INSTALL_CONFIG_PREFIX.length), 'base64url').toString('utf8'),
    )
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  const serverUrl = record.serverUrl
  const computerId = record.computerId
  const enrollmentCode = record.enrollmentCode
  if (typeof serverUrl !== 'string' || typeof enrollmentCode !== 'string') return null
  if (typeof computerId !== 'number' || !Number.isSafeInteger(computerId) || computerId <= 0)
    return null
  if (enrollmentCode.length === 0) return null
  try {
    const url = new URL(serverUrl)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  } catch {
    return null
  }
  return { serverUrl: new URL(serverUrl).origin, computerId, enrollmentCode }
}
