import { createPrivateKey, generateKeyPairSync } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { JWK } from 'oidc-provider'
import type { ServerOrm } from '../db/database.js'
import { serverConfigs } from '../db/schema.js'
import type { SecretBox } from '../secret-box.js'
import { SECRET_AAD } from '../secret-fields.js'

/** 未登记进 SERVER_CONFIG_KEYS 的内部键：只在 OIDC 服务里读写，不出现在任何配置界面。 */
export const OIDC_SIGNING_KEY_CONFIG_KEY = 'BEECODEAI_SERVER_OIDC_SIGNING_KEY_PEM'

export function signingKeyPemToJwk(pem: string): JWK {
  const key = createPrivateKey(pem)
  return { ...(key.export({ format: 'jwk' }) as JWK), use: 'sig', alg: 'RS256' }
}

function generatePem(): string {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  return privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
}

/**
 * 读取持久化的 RS256 私钥；不存在则生成并用 SecretBox 加密写入 serverConfigs。
 * 写库失败直接抛错（调用方的单飞 Promise 会失败），绝不退回内存 key —— 否则 jwks 重启就变。
 */
export async function loadOrCreateSigningKeyPem(orm: ServerOrm, box: SecretBox): Promise<string> {
  const read = async (): Promise<string | null> => {
    const [row] = await orm
      .select({ value: serverConfigs.value })
      .from(serverConfigs)
      .where(eq(serverConfigs.key, OIDC_SIGNING_KEY_CONFIG_KEY))
      .limit(1)
    return row ? box.open(SECRET_AAD.serverConfigsValue, row.value) : null
  }
  const existing = await read()
  if (existing) return existing
  const generated = generatePem()
  await orm
    .insert(serverConfigs)
    .values({
      key: OIDC_SIGNING_KEY_CONFIG_KEY,
      value: box.seal(SECRET_AAD.serverConfigsValue, generated),
      updatedAt: Date.now(),
      updatedByUserId: 0,
    })
    .onConflictDoNothing()
  const persisted = await read()
  if (!persisted) throw new Error('OIDC signing key persistence failed')
  return persisted
}
