/**
 * QA 测试配置加载器
 *
 * 从 scripts/playwright-android/.env 读取环境变量。
 * 使用前将凭证提供的 env 文件复制为 .env：
 *   cp <凭证 env 文件路径> scripts/playwright-android/.env
 *
 * 使用方式：
 *   import { loadConfig } from './config.js'
 *   const config = loadConfig()
 */

import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const envPath = resolve(__dirname, '.env')

function loadEnvFile() {
  try {
    const content = readFileSync(envPath, 'utf-8')
    for (const line of content.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const eqIdx = trimmed.indexOf('=')
      if (eqIdx === -1) continue
      const key = trimmed.slice(0, eqIdx).trim()
      const value = trimmed.slice(eqIdx + 1).trim()
      if (!process.env[key]) {
        process.env[key] = value
      }
    }
    console.log(`  Loaded env from ${envPath}`)
  } catch {
    console.warn('  No .env file found. Using existing env vars or defaults.')
  }
}

loadEnvFile()

/**
 * @typedef {Object} QaConfig
 * @property {string} deviceSerial
 * @property {string} deviceSerial2
 * @property {string} serverUrl
 * @property {string} collectionId
 * @property {string} agentId
 * @property {string} taskId
 * @property {string} appPkgDev
 * @property {string} appPkgProd
 * @property {string} apkDevDebug
 * @property {string} apkProdDebug
 */

/** @returns {QaConfig} */
export function loadConfig() {
  return {
    deviceSerial: process.env.QA_DEVICE_SERIAL_1 || '',
    deviceSerial2: process.env.QA_DEVICE_SERIAL_2 || '',
    serverUrl: process.env.QA_SERVER_URL || '',
    collectionId: process.env.QA_COLLECTION_ID || '',
    agentId: process.env.QA_AGENT_ID || '',
    taskId: process.env.QA_TASK_ID || '',
    appPkgDev: process.env.QA_APP_PKG_DEV || '',
    appPkgProd: process.env.QA_APP_PKG_PROD || '',
    apkDevDebug:
      process.env.QA_APK_DEV_DEBUG || 'android/app/build/outputs/apk/dev/debug/app-dev-debug.apk',
    apkProdDebug:
      process.env.QA_APK_PROD_DEBUG ||
      'android/app/build/outputs/apk/prod/debug/app-prod-debug.apk',
  }
}
