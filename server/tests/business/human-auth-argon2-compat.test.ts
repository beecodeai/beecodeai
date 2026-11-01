import { describe, expect, it } from 'vitest'
import { hashHumanPassword, verifyHumanPassword } from '../../src/human-auth.js'

/**
 * 由旧的原生 argon2 包（argon2@0.44.0，Node v24.14.0，Argon2id，m=19456,t=2,p=1,hashLen=32）
 * 在换依赖之前生成的真实 PHC 字符串，口令 "correct horse battery staple"、salt 为 16 字节 0x07。
 * 注意参数顺序是原生 argon2 的 m,p,t（hash-wasm 输出是 m,t,p），用来证明两种顺序都能解析。
 * 生成命令：
 *   const argon2 = require('argon2')
 *   await argon2.hash(pw, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2,
 *     parallelism: 1, hashLength: 32, salt: Buffer.alloc(16, 7) })
 * 换成 hash-wasm 后，存量密码必须原样可校验；参数或 PHC 编码漂移会在这里失败。
 */
const LEGACY_NATIVE_ARGON2_HASH =
  '$argon2id$v=19$m=19456,p=1,t=2$BwcHBwcHBwcHBwcHBwcHBw$eZ8SueF3EIJEgtgpg1rLafWpNVv3dMTwc0KCOxG5CSg'
const LEGACY_PASSWORD = 'correct horse battery staple'

describe('human password hashing (hash-wasm)', () => {
  it('verifies a hash produced by the previous native argon2 build', async () => {
    expect(await verifyHumanPassword(LEGACY_NATIVE_ARGON2_HASH, LEGACY_PASSWORD)).toBe(true)
    expect(await verifyHumanPassword(LEGACY_NATIVE_ARGON2_HASH, 'wrong password')).toBe(false)
  })

  it('verifies the native parameter order (m,p,t)', async () => {
    expect(await verifyHumanPassword(LEGACY_NATIVE_ARGON2_HASH, LEGACY_PASSWORD)).toBe(true)
  })

  it('emits argon2id PHC strings with the same parameters', async () => {
    const hash = await hashHumanPassword(LEGACY_PASSWORD)
    expect(hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/)
    expect(await verifyHumanPassword(hash, LEGACY_PASSWORD)).toBe(true)
  })
})
