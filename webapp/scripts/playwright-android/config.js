/**
 * QA 测试配置加载器
 *
 * 从 .env 文件（由 beecodeai data-source 物化）读取环境变量。
 *
 * 使用方式：
 *   import { loadConfig } from '../config.js'
 *   const config = loadConfig()
 *   config.deviceSerial   // QA_DEVICE_SERIAL_1
 */

import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))

/** 尝试从多个位置加载 .env 文件 */
function loadEnvFile() {
  const taskDir = process.env.BEECODEAI_TASK_DIR
  const candidates = [
    // beecodeai data-source 物化的 env 文件（daemon 环境）
    taskDir ? resolve(taskDir, 'data-sources', 'beecodeai-dev-devices.env') : null,
    // 脚本同目录 .env
    resolve(__dirname, '.env'),
    // 上级目录 .env
    resolve(__dirname, '..', '.env'),
    // 当前工作目录 .env
    resolve(process.cwd(), '.env'),
  ].filter(Boolean) as string[]
  for (const path of candidates) {
    try {
      const content = readFileSync(path, 'utf-8')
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
      console.log(`  Loaded .env from ${path}`)
      return
    } catch {
      // file not found, try next
    }
  }
  console.warn('  No .env file found. Using existing env vars or defaults.')
}

loadEnvFile()

export interface QaConfig {
  deviceSerial: string
  deviceSerial2: string
  lanIp: string
  daemonPort: string
  appPkgDev: string
  appPkgProd: string
  apkDevDebug: string
  apkProdDebug: string
}

export function loadConfig(): QaConfig {
  return {
    deviceSerial: process.env.QA_DEVICE_SERIAL_1 || '',
    deviceSerial2: process.env.QA_DEVICE_SERIAL_2 || '',
    lanIp: process.env.QA_LAN_IP || '',
    daemonPort: process.env.QA_DAEMON_PORT || '',
    appPkgDev: process.env.QA_APP_PKG_DEV || '',
    appPkgProd: process.env.QA_APP_PKG_PROD || '',
    apkDevDebug: process.env.QA_APK_DEV_DEBUG || 'android/app/build/outputs/apk/dev/debug/app-dev-debug.apk',
    apkProdDebug: process.env.QA_APK_PROD_DEBUG || 'android/app/build/outputs/apk/prod/debug/app-prod-debug.apk',
  }
}
