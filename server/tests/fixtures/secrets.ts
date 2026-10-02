import type { ServerOrm } from '../../src/db/database.js'
import { createSecretBox } from '../../src/secret-box.js'
import { encryptExistingSecrets } from '../../src/secret-migration.js'

/**
 * 测试夹具：把 raw SQL / ORM 直插进库的明文敏感列转成密文，等价于 Server 启动时的部署迁移。
 *
 * 使用 `createSecretBox()`（默认开发主密钥），与测试里 `createServerDependencies` 构造的
 * `deps.secretBox` 同钥；按列名 INSERT/UPDATE（raw 与 ORM）后调用即可。
 */
export async function encryptSeededSecrets(orm: ServerOrm): Promise<void> {
  await encryptExistingSecrets(orm, createSecretBox(), { apply: true })
}
