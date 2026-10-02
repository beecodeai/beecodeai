import { afterEach, describe, expect, it, vi } from 'vitest'
import { BeeCodeAIServer } from '../../src/server.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const databases: OpenTestDatabase[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const database of databases.splice(0).reverse()) await database.cleanup()
})

/**
 * SEC-01 启动接线回归：Server 必须在 listen 之前完成存量明文迁移；错钥必须在启动时 fail loud。
 *
 * 变异：去掉 server.ts 的 encryptExistingSecrets → 「加密」断言转红；去掉 assertSecretCanaries
 * → 「错钥 start() reject」断言转红。
 */
describe('SEC-01 startup wiring', () => {
  it('migrates legacy plaintext before serving and fails loud on a wrong key', async () => {
    const target = await openTestDatabase('sec01_startup')
    databases.push(target)
    await target.query(
      'INSERT INTO "credentials" ("name","ownerUserId","envText","createdAt","updatedAt") VALUES ($1,1,$2,1,1)',
      ['startup-legacy', 'LEGACY=1'],
    )
    expect(
      (
        await target.one<{ envText: string }>(
          'SELECT "envText" FROM "credentials" WHERE "name"=$1',
          ['startup-legacy'],
        )
      )?.envText,
    ).toBe('LEGACY=1')

    // 非 prod + 空主密钥 → 使用内置开发默认钥；start() 成功即表示已过迁移与 canary。
    vi.stubEnv('BEECODEAI_SERVER_SECRET_KEY', '')
    const first = new BeeCodeAIServer({ databaseUrl: target.appUrl, host: '127.0.0.1', port: 0 })
    const { port } = await first.start()
    expect(port).toBeGreaterThan(0)
    await first.stop()

    const migrated = await target.one<{ envText: string }>(
      'SELECT "envText" FROM "credentials" WHERE "name"=$1',
      ['startup-legacy'],
    )
    expect(String(migrated?.envText)).toMatch(/^enc:aes:/)

    // 错误主密钥：canary 深解失败，start() 必须 reject（不静默降级、不 healthy）。
    vi.stubEnv('BEECODEAI_SERVER_SECRET_KEY', 'wrong-key-for-startup-test')
    const second = new BeeCodeAIServer({ databaseUrl: target.appUrl, host: '127.0.0.1', port: 0 })
    await expect(second.start()).rejects.toThrow(/Secret decryption failed|authentication failed/i)
  })
})
