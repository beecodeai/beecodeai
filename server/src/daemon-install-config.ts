const DAEMON_INSTALL_CONFIG_PREFIX = 'beecodeai_'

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
