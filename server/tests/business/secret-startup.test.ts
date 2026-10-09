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
 * SEC-01 启动接线回归：Server 在 listen 前做密文 canary 深解，错钥必须 fail loud。
 *
 * 启动路径不再做存量明文迁移（由一次性转换流程负责）；明文读取由读侧
 * SecretDecryptFailed 兜底。变异：去掉 server.ts 的 assertSecretCanaries
 * → 「错钥 start() reject」断言转红。
 */
describe('SEC-01 startup wiring', () => {
  it('passes the canary with the right key and fails loud on a wrong key', async () => {
    const target = await openTestDatabase('sec01_startup')
    databases.push(target)
    await target.query(
      'INSERT INTO "credentials" ("name","ownerUserId","envText","createdAt","updatedAt") VALUES ($1,1,$2,1,1)',
      ['startup-secret', 'LEGACY=1'],
    )
    await encryptSeededSecrets(target.database.orm)

    // 非 prod + 空主密钥 → 内置开发默认钥；start() 成功即 canary 通过。
    vi.stubEnv('BEECODEAI_SERVER_SECRET_KEY', '')
    const first = new BeeCodeAIServer({ databaseUrl: target.appUrl, host: '127.0.0.1', port: 0 })
    const { port } = await first.start()
    expect(port).toBeGreaterThan(0)
    await first.stop()

    // 错误主密钥：canary 深解失败，start() 必须 reject（不静默降级、不 healthy）。
    vi.stubEnv('BEECODEAI_SERVER_SECRET_KEY', 'wrong-key-for-startup-test')
    const second = new BeeCodeAIServer({ databaseUrl: target.appUrl, host: '127.0.0.1', port: 0 })
    await expect(second.start()).rejects.toThrow(/数据读取失败，请联系管理员/)
  })
})
