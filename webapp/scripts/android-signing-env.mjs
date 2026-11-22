import { readFileSync } from 'node:fs'

/** 环境变量：安卓签名 env 文件的路径。没有默认值，必须由调用方按任务显式提供。 */
export const ANDROID_SIGNING_ENV_FILE = 'BEECODEAI_ANDROID_SIGNING_ENV_FILE'

export const ANDROID_SIGNING_KEYS = Object.freeze([
  'BEECODEAI_ANDROID_KEYSTORE',
  'BEECODEAI_ANDROID_KEYSTORE_PASSWORD',
  'BEECODEAI_ANDROID_KEY_ALIAS',
  'BEECODEAI_ANDROID_KEY_PASSWORD',
])

/** 解析 KEY=VALUE；只取签名相关的键，忽略注释、空行和其它键。 */
export function parseAndroidSigningEnv(text) {
  const values = {}
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index].trim()
    if (!raw || raw.startsWith('#')) continue
    const separator = raw.indexOf('=')
    if (separator <= 0) throw new Error(`安卓签名 env 文件第 ${index + 1} 行不是 KEY=VALUE`)
    const key = raw.slice(0, separator).trim()
    if (!ANDROID_SIGNING_KEYS.includes(key)) continue
    let value = raw.slice(separator + 1).trim()
    const quoted =
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    if (quoted && value.length >= 2) value = value.slice(1, -1)
    values[key] = value
  }
  return values
}

/**
 * 从 BEECODEAI_ANDROID_SIGNING_ENV_FILE 读取路径并补齐四个签名变量。
 * 已显式设置的变量优先；没设置路径时返回 loaded=false，由调用方统一报缺失。
 */
export function loadAndroidSigningEnv(env = process.env) {
  const file = (env[ANDROID_SIGNING_ENV_FILE] ?? '').trim()
  if (!file) return { file: null, loaded: false }
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    throw new Error(
      `读取安卓签名 env 文件失败：${file}（${error instanceof Error ? error.message : String(error)}）`,
    )
  }
  const values = parseAndroidSigningEnv(text)
  for (const key of ANDROID_SIGNING_KEYS) {
    if (!env[key] && values[key]) env[key] = values[key]
  }
  return { file, loaded: true }
}

export function missingAndroidSigningEnv(env = process.env) {
  return ANDROID_SIGNING_KEYS.filter((key) => !env[key])
}
