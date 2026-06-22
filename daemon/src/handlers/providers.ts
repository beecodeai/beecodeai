/**
 * Providers handler — 读取 ~/.claude/ccc.json 配置（P1 重构：返回值）
 *
 * 返回 providers + currentProvider + settingsEnv 供 APP 端使用。
 * 通过 BEECODEAI_CCC_JSON_PATH 环境变量可覆盖路径（测试用）。
 */

import { readFile } from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import type { RpcHandler } from '../rpc'
import { ProvidersConfigSchema } from '../schemas/wire-outbound/providers'

const CCC_PATH_ENV = 'BEECODEAI_CCC_JSON_PATH'

function getCccPath(): string {
  if (process.env[CCC_PATH_ENV]) {
    return process.env[CCC_PATH_ENV]
  }
  return path.join(os.homedir(), '.claude', 'ccc.json')
}

interface CccJson {
  providers?: Record<string, { env: Record<string, string> }>
  current_provider?: string
  settings?: { env?: Record<string, string> }
}

interface ProvidersConfig {
  providers: Record<string, unknown>
  currentProvider: string | null
  settingsEnv: Record<string, string>
}

export const handleGetProvidersConfig: RpcHandler<
  Record<string, unknown>,
  ProvidersConfig
> = async () => {
  return getProvidersConfigDirect()
}

/** 直接获取 providers 配置（不依赖 Context，用于 HTTP 路由） */
export async function getProvidersConfigDirect(): Promise<ProvidersConfig> {
  const empty: ProvidersConfig = { providers: {}, currentProvider: null, settingsEnv: {} }

  let raw: string
  try {
    raw = await readFile(getCccPath(), 'utf-8')
  } catch {
    console.warn(`[providers] ccc.json not found or unreadable: ${getCccPath()}`)
    return empty
  }

  let data: CccJson
  try {
    data = JSON.parse(raw)
  } catch {
    console.error(`[providers] Invalid JSON in ccc.json: ${getCccPath()}`)
    return empty
  }

  return ProvidersConfigSchema.parse({
    providers: data.providers ?? {},
    currentProvider: data.current_provider ?? null,
    settingsEnv: data.settings?.env ?? {},
  })
}
