import { afterEach, describe, expect, it, vi } from 'vitest'
import { BeeCodeAIServer } from '../../src/server.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

const databases: OpenTestDatabase[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const database of databases.splice(0).reverse()) await database.cleanup()
})

/**
 * SEC-01 启动接线回归：密文 canary 深解在「数据库段」里做，错钥不能被当成可用。
 *
 * 现在的契约：Server 先监听、再异步就绪，所以错钥不再让 start() reject；
 * 但必须在 health 上说清「数据库段失败 + canary_failed」，让安装器/本机页拒绝放行。
 * 变异：去掉 lifecycle.ts 的 assertSecretCanaries → 下面的 state 会变成 ready，断言转红。
 */
describe('SEC-01 startup wiring', () => {
  it('passes the canary with the right key and reports a failed database segment on a wrong key', async () => {
    const target = await openTestDatabase('sec01_startup')
    databases.push(target)
    await target.query(
      'INSERT INTO "credentials" ("name","ownerUserId","envText","createdAt","updatedAt") VALUES ($1,1,$2,1,1)',
      ['startup-secret', 'LEGACY=1'],
    )
    await encryptSeededSecrets(target.database.orm)

    // 非 prod + 空主密钥 → 内置开发默认钥；两段都走完后 health 必须是 ready。
    vi.stubEnv('BEECODEAI_SERVER_SECRET_KEY', '')
    const first = new BeeCodeAIServer({ databaseUrl: target.appUrl, host: '127.0.0.1', port: 0 })
    const { port } = await first.start()
    expect(port).toBeGreaterThan(0)
    expect(await waitForState(port, (state) => state === 'ready')).toBe('ready')
    await first.stop()

    // 错误主密钥：canary 深解失败。进程照常活着（不再 exit 1），但 health 如实报失败。
    vi.stubEnv('BEECODEAI_SERVER_SECRET_KEY', 'wrong-key-for-startup-test')
    const second = new BeeCodeAIServer({ databaseUrl: target.appUrl, host: '127.0.0.1', port: 0 })
    const started = await second.start()
    const body = await waitForBody(started.port)
    expect(body.state).toBe('database_failed')
    expect(body.error).toBe('canary_failed')
    expect(body.ready).toBe(false)
    await second.stop()
  })
})

async function health(port: number): Promise<Record<string, unknown>> {
  const response = await fetch(`http://127.0.0.1:${port}/api/server/health`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  })
  return (await response.json()) as Record<string, unknown>
}

async function waitForState(port: number, done: (state: unknown) => boolean): Promise<unknown> {
  return (await waitForBody(port, done)).state
}

async function waitForBody(
  port: number,
  done: (body: Record<string, unknown>) => boolean = (body) =>
    body.state !== 'database_initializing',
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 10_000
  let body = await health(port)
  while (!done(body) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    body = await health(port)
  }
  return body
}
