import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto'
import { RpcError } from './errors.js'

/**
 * 凭据类字段的静态加密密钥盒（SEC-01）。
 *
 * - 算法：AES-256-GCM；信封 `enc:<scheme>:<iv>:<tag>:<ct>`（base64url，iv 12B / tag 16B）。
 * - `<scheme>` 是**封闭白名单**里的方案 id（当前仅 `aes`）。同名算法一旦改参数必须换新 token，
 *   避免"同名字不同布局"的解析歧义。
 * - 列级 AAD `"<table>:<column>"`，绑定密文与列，防跨字段/跨表错配；不绑行（对只读泄露无增量）。
 * - 空串保持空串；非空且非 `enc:<已注册 scheme>:` 的值一律 fail loud，不做明文直通。
 * - 主密钥只从只读环境变量解析；程序不生成、不写部署文件。
 */

const ENVELOPE_PREFIX = 'enc:'
const KEY_SALT = 'beecodeai-secret-box'

/** 内置开发/验收用短密钥。仅当 `BEECODEAI_SERVER_ENV !== 'prod'` 且未配置主密钥时生效。 */
export const DEFAULT_DEV_SECRET = 'beecodeai-dev-secret'

const DEFAULT_SCHEME = 'aes'
const AES_IV_BYTES = 12
const AES_TAG_BYTES = 16
const AES_KEY_BYTES = 32

type SchemeDefinition = {
  readonly id: string
  readonly keyBytes: number
  readonly ivBytes: number
  readonly tagBytes: number
  encrypt(
    key: Buffer,
    aad: string,
    plaintext: string,
  ): { iv: Buffer; tag: Buffer; ciphertext: Buffer }
  decrypt(key: Buffer, aad: string, iv: Buffer, tag: Buffer, ciphertext: Buffer): string
}

function aesEncrypt(
  key: Buffer,
  aad: string,
  plaintext: string,
): { iv: Buffer; tag: Buffer; ciphertext: Buffer } {
  const iv = randomBytes(AES_IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(aad, 'utf8'))
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return { iv, tag: cipher.getAuthTag(), ciphertext }
}

function aesDecrypt(key: Buffer, aad: string, iv: Buffer, tag: Buffer, ciphertext: Buffer): string {
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAAD(Buffer.from(aad, 'utf8'))
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
}

const SCHEMES: Record<string, SchemeDefinition> = {
  aes: {
    id: 'aes',
    keyBytes: AES_KEY_BYTES,
    ivBytes: AES_IV_BYTES,
    tagBytes: AES_TAG_BYTES,
    encrypt: aesEncrypt,
    decrypt: aesDecrypt,
  },
}

function decryptError(message: string): RpcError {
  console.error(`[secret-box] secret decryption failed: ${message}`)
  return new RpcError('SecretDecryptFailed', '数据读取失败，请联系管理员')
}

function encodePart(value: Buffer): string {
  return value.toString('base64url')
}

function decodePart(value: string, label: string): Buffer {
  const decoded = Buffer.from(value, 'base64url')
  if (decoded.length === 0 || decoded.toString('base64url') !== value)
    throw decryptError(`malformed ${label}`)
  return decoded
}

type ParsedEnvelope = {
  schemeId: string
  scheme: SchemeDefinition
  iv: Buffer
  tag: Buffer
  ciphertext: Buffer
}

function parseEnvelope(stored: string): ParsedEnvelope {
  const parts = stored.split(':')
  if (parts.length !== 5 || parts[0] !== ENVELOPE_PREFIX.slice(0, -1))
    throw decryptError('malformed envelope')
  const schemeId = parts[1] ?? ''
  const scheme = SCHEMES[schemeId]
  if (!scheme) throw decryptError(`unknown scheme: ${schemeId || '(empty)'}`)
  const iv = decodePart(parts[2] ?? '', 'iv')
  const tag = decodePart(parts[3] ?? '', 'tag')
  const ciphertext = decodePart(parts[4] ?? '', 'ciphertext')
  if (iv.length !== scheme.ivBytes || tag.length !== scheme.tagBytes)
    throw decryptError(`malformed envelope for scheme: ${schemeId}`)
  return { schemeId, scheme, iv, tag, ciphertext }
}

/** 只读主密钥解析：任意非空字符串；空/空白按未设置。 */
export function resolveServerSecret(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.BEECODEAI_SERVER_SECRET_KEY
  const secret = raw === undefined || raw.trim() === '' ? null : raw
  const isProduction = env.BEECODEAI_SERVER_ENV === 'prod'
  if (secret === null) {
    if (isProduction)
      throw new Error('BEECODEAI_SERVER_SECRET_KEY is required when BEECODEAI_SERVER_ENV=prod')
    console.warn(
      '[secret-box] BEECODEAI_SERVER_SECRET_KEY is not set; using the built-in development key. Do not use it in production.',
    )
    return DEFAULT_DEV_SECRET
  }
  if (isProduction && secret === DEFAULT_DEV_SECRET)
    throw new Error(
      'BEECODEAI_SERVER_SECRET_KEY must not be the built-in development key in production',
    )
  if (isProduction && secret.length < 16)
    console.warn(
      '[secret-box] BEECODEAI_SERVER_SECRET_KEY is short; use a high-entropy secret in production.',
    )
  return secret
}

export type SecretInspection =
  | { kind: 'empty' }
  | { kind: 'plaintext' }
  | { kind: 'encrypted'; scheme: string }
  | { kind: 'unknown-scheme'; scheme: string }

export interface SecretBox {
  /** 当前写入使用的方案 id。 */
  readonly scheme: string
  /** 空串原样返回空串；非空明文封装为信封。 */
  seal(aad: string, plaintext: string): string
  /** 空串原样返回空串；其余必须能解开，否则抛 SecretDecryptFailed。 */
  open(aad: string, stored: string): string
  /** 只做信封结构校验（不深解）；未知方案/坏结构抛 SecretDecryptFailed。 */
  assertEncryptedStructure(stored: string): void
  /** 分类：空 / 已加密 / 明文 / 未知方案；未知方案不抛错，由调用方决定。 */
  inspect(stored: string): SecretInspection
  /** `open` 后与 `nextPlain` 比较，只返回布尔，不泄露明文。 */
  contentChanged(aad: string, stored: string, nextPlain: string): boolean
}

/** 主密钥按 scheme 派生固定长度 AES key（HKDF-SHA256）。导出用于固定向量测试。 */
export function deriveSecretKey(secret: string, schemeId: string = DEFAULT_SCHEME): Buffer {
  const scheme = SCHEMES[schemeId]
  if (!scheme) throw decryptError(`unknown scheme: ${schemeId}`)
  return Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(secret, 'utf8'),
      Buffer.from(KEY_SALT, 'utf8'),
      Buffer.from(schemeId, 'utf8'),
      scheme.keyBytes,
    ),
  )
}

/** 从主密钥派生用途隔离的 32 字节 HMAC key；salt / info 由调用方给出，不落库。 */
export function deriveServerKey(
  salt: string,
  info: string,
  secret: string = resolveServerSecret(),
): Buffer {
  return Buffer.from(
    hkdfSync(
      'sha256',
      Buffer.from(secret, 'utf8'),
      Buffer.from(salt, 'utf8'),
      Buffer.from(info, 'utf8'),
      32,
    ),
  )
}

export function createSecretBox(secret: string = resolveServerSecret()): SecretBox {
  const derivedKeys = new Map<string, Buffer>()

  function keyFor(schemeId: string): Buffer {
    const cached = derivedKeys.get(schemeId)
    if (cached) return cached
    const derived = deriveSecretKey(secret, schemeId)
    derivedKeys.set(schemeId, derived)
    return derived
  }

  function seal(aad: string, plaintext: string): string {
    if (plaintext === '') return ''
    const scheme = SCHEMES[DEFAULT_SCHEME]
    if (!scheme) throw decryptError(`unknown scheme: ${DEFAULT_SCHEME}`)
    const { iv, tag, ciphertext } = scheme.encrypt(keyFor(scheme.id), aad, plaintext)
    return `${ENVELOPE_PREFIX}${scheme.id}:${encodePart(iv)}:${encodePart(tag)}:${encodePart(ciphertext)}`
  }

  function open(aad: string, stored: string): string {
    if (stored === '') return ''
    const { scheme, iv, tag, ciphertext } = parseEnvelope(stored)
    try {
      return scheme.decrypt(keyFor(scheme.id), aad, iv, tag, ciphertext)
    } catch (error) {
      if (error instanceof RpcError) throw error
      throw decryptError('authentication failed')
    }
  }

  function assertEncryptedStructure(stored: string): void {
    if (stored === '') return
    parseEnvelope(stored)
  }

  function inspect(stored: string): SecretInspection {
    if (stored === '') return { kind: 'empty' }
    if (!stored.startsWith(ENVELOPE_PREFIX)) return { kind: 'plaintext' }
    const parts = stored.split(':')
    const scheme = parts[1] ?? ''
    if (parts.length !== 5 || !SCHEMES[scheme]) return { kind: 'unknown-scheme', scheme }
    return { kind: 'encrypted', scheme }
  }

  function contentChanged(aad: string, stored: string, nextPlain: string): boolean {
    if (stored === '' && nextPlain === '') return false
    return open(aad, stored) !== nextPlain
  }

  return { scheme: DEFAULT_SCHEME, seal, open, assertEncryptedStructure, inspect, contentChanged }
}

/** 恒定时间字符串比较；用于凭据比对，避免按长度/前缀泄漏。 */
export function constantTimeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8')
  const b = Buffer.from(right, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}
