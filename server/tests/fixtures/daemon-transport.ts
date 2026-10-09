import { eq } from 'drizzle-orm'
import type { DaemonTransport } from '../../src/daemon-client.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { computers } from '../../src/db/schema.js'
import { createSecretBox } from '../../src/secret-box.js'
import { SECRET_AAD } from '../../src/secret-fields.js'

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
 * 业务测试用的传输替身：按 computerId 取测试登记的 fake Daemon endpoint 与 DB 的
 * computerToken，转发到测试里起的 fake Daemon HTTP server。生产传输是反向隧道
 * （DaemonTunnelRegistry）；隧道接缝本身由 tests/daemon-tunnel 的 seam 契约测试覆盖，
 * 业务测试不重复验证。
 */
export function createTestDaemonTransport(db: ServerDatabase): DaemonTransport {
  const box = createSecretBox()
  const targetFor = async (computerId: number) => {
    const endpoint = endpoints.get(Number(computerId))
    if (!endpoint) return null
    const [row] = await db.orm
      .select({ token: computers.computerToken })
      .from(computers)
      .where(eq(computers.id, computerId))
      .limit(1)
    const token = row?.token == null ? null : box.open(SECRET_AAD.computersComputerToken, row.token)
    return { endpoint, token }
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
        if (target.token && !headers.has('authorization'))
          headers.set('authorization', `Computer ${target.token}`)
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
