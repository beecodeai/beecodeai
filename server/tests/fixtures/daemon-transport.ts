import type { DaemonTransport } from '../../src/daemon-client.js'
import type { ServerDatabase } from '../../src/db/database.js'

/**
 * 测试夹具：登记某 Computer 在测试里起的 fake Daemon base URL。
 * 生产不再持久化 Daemon 地址（反向隧道按 computerId 寻址），测试用内存登记替代。
 */
const endpoints = new Map<number, string>()

export function setTestDaemonEndpoint(computerId: number, endpoint: string): void {
  endpoints.set(Number(computerId), endpoint.replace(/\/+$/, ''))
}

export function clearTestDaemonEndpoint(computerId: number): void {
  endpoints.delete(Number(computerId))
}

/**
 * 业务测试用的传输替身：按 computerId 取测试登记的 fake Daemon endpoint，转发到测试里起的
 * fake Daemon HTTP server。生产传输是反向隧道（DaemonTunnelRegistry）；隧道接缝本身由
 * tests/daemon-tunnel 的 seam 契约测试覆盖，业务测试不重复验证。
 *
 * 令牌不再从库里取：库里只有摘要，测试的 fake Daemon 不校验 Computer 凭证。
 */
export function createTestDaemonTransport(_db: ServerDatabase): DaemonTransport {
  const targetFor = async (computerId: number) => {
    const endpoint = endpoints.get(Number(computerId))
    if (!endpoint) return null
    return { endpoint }
  }
  return {
    fetcherFor(computerId: number): typeof fetch {
      return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const target = await targetFor(computerId)
        if (!target) throw new Error('ComputerOffline')
        const url = new URL(
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
          'http://daemon.tunnel',
        )
        const headers = new Headers(init?.headers)
        return fetch(`${target.endpoint}${url.pathname}${url.search}`, {
          ...init,
          headers,
          redirect: 'error',
        })
      }) as typeof fetch
    },
    isReachable(): boolean {
      // 测试替身无法同步探测；生产可达性由反向隧道接缝测试覆盖。
      return true
    },
    recordSuccess(): void {
      /* no-op */
    },
  }
}
