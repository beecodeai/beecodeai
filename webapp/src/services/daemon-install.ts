import type { PrepareInstallConfigResult } from '@/lib/schemas/computers-api'
import { createClient } from '@/lib/sdk/client'

/**
 * 用当前业务地址重编码配置码。请求发到当前服务器；服务端校验原码并返回新码，
 * 守护进程拿到的新码就用这个地址。没有当前服务器时调用方跳过。
 */
export async function prepareDaemonInstallConfig(
  code: string,
  serverUrl: string,
): Promise<PrepareInstallConfigResult> {
  const origin = new URL(serverUrl).origin
  const client = createClient({ url: origin, requestTimeoutMs: 10_000 })
  try {
    return await client.computer.prepareInstallConfig({ code, serverUrl: origin })
  } finally {
    await client.close().catch(() => undefined)
  }
}
