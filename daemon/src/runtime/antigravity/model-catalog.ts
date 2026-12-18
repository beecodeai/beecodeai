import type { ChildProcess } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type AntigravityConnection, createAntigravityConnection } from './client-connection'
import {
  ANTIGRAVITY_ACP_REQUEST_TIMEOUT_MS,
  ANTIGRAVITY_ACP_STARTUP_TIMEOUT_MS,
  terminateAntigravityProcess,
  withAntigravityTimeout,
} from './process-cleanup'

export interface AntigravityModelFamily {
  value: string
  displayName: string
  /** 仅具体值（来自 ACP thought_level.options[].value），不含默认值。 */
  reasoningEffortOptions: string[]
}

export interface AntigravityCatalogConnection {
  newSession(params: { cwd: string; mcpServers: [] }): Promise<{
    sessionId?: string
    configOptions?: unknown
  }>
  setSessionConfigOption(params: {
    sessionId: string
    configId: string
    value: string
  }): Promise<{ configOptions?: unknown }>
  closeSession(params: { sessionId: string }): Promise<unknown>
}

export interface AntigravityCatalogProbeInput {
  executable: string
  env: Record<string, string>
  timeoutMs?: number
}

export const ANTIGRAVITY_CATALOG_PROBE_TIMEOUT_MS = 20_000

type ConfigOptions = Array<Record<string, unknown>>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readConfigOptions(value: unknown, context: string): ConfigOptions {
  if (!Array.isArray(value)) throw new Error(`ACP ${context} 缺少 configOptions`)
  return value.filter(isRecord)
}

function findConfigOption(options: ConfigOptions, id: string): Record<string, unknown> | undefined {
  return options.find((option) => option.id === id)
}

interface ModelOption {
  value: string
  displayName: string
}

function readModelOptions(configOptions: ConfigOptions): ModelOption[] {
  const modelOption = findConfigOption(configOptions, 'model')
  if (!modelOption) throw new Error('ACP configOptions 缺少 model 配置项')
  const rawOptions = modelOption.options
  if (!Array.isArray(rawOptions)) throw new Error('ACP model 配置项缺少 options')
  return rawOptions.map((raw) => {
    if (!isRecord(raw) || typeof raw.value !== 'string' || raw.value.trim() === '')
      throw new Error('ACP model.options 数据无效')
    const displayName =
      typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : raw.value
    return { value: raw.value, displayName }
  })
}

function readReasoningEffortOptions(option: Record<string, unknown>): string[] {
  const rawOptions = option.options
  if (!Array.isArray(rawOptions)) throw new Error('ACP thought_level 配置项缺少 options')
  return rawOptions.map((raw) => {
    if (!isRecord(raw) || typeof raw.value !== 'string' || raw.value.trim() === '')
      throw new Error('ACP thought_level.options 数据无效')
    // 只取 value（如 low/medium/high/xhigh），不采用 ACP 的展示名（如 Extra）。
    return raw.value
  })
}

/**
 * 从 configOptions 读取模型目录与逐模型推理强度枚举。
 * 协议结构异常（缺 configOptions / model / options、数据无效）必须抛错，不能静默退化成默认模型。
 */
export async function readAntigravityModelCatalogFromSession(
  conn: AntigravityCatalogConnection,
  sessionId: string,
  initialConfigOptions: unknown,
  timeoutMs = ANTIGRAVITY_ACP_REQUEST_TIMEOUT_MS,
): Promise<AntigravityModelFamily[]> {
  let configOptions = readConfigOptions(initialConfigOptions, 'session/new')
  const models = readModelOptions(configOptions)
  let currentModel = findConfigOption(configOptions, 'model')?.currentValue
  const catalog: AntigravityModelFamily[] = []
  for (const model of models) {
    if (currentModel !== model.value) {
      const response = await withAntigravityTimeout(
        conn.setSessionConfigOption({ sessionId, configId: 'model', value: model.value }),
        'session/set_config_option(model)',
        timeoutMs,
      )
      configOptions = readConfigOptions(response.configOptions, 'session/set_config_option(model)')
      const updated = findConfigOption(configOptions, 'model')
      currentModel = typeof updated?.currentValue === 'string' ? updated.currentValue : model.value
    }
    const thoughtOption = findConfigOption(configOptions, 'thought_level')
    catalog.push({
      value: model.value,
      displayName: model.displayName,
      reasoningEffortOptions: thoughtOption ? readReasoningEffortOptions(thoughtOption) : [],
    })
  }
  return catalog
}

/**
 * 用隔离的临时 gemini 目录启动一次 ACP 会话，读取账号模型目录后清理会话/进程/临时目录；
 * 不发 prompt、不写用户已有会话；整体超时 20 秒。
 */
export async function probeAntigravityModelCatalog(
  input: AntigravityCatalogProbeInput,
): Promise<AntigravityModelFamily[]> {
  const timeoutMs = input.timeoutMs ?? ANTIGRAVITY_CATALOG_PROBE_TIMEOUT_MS
  const workdir = await mkdtemp(join(tmpdir(), 'beecodeai-antigravity-catalog-'))
  let proc: ChildProcess | undefined
  let connection: AntigravityConnection | undefined
  let sessionId: string | undefined
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    if (proc) void terminateAntigravityProcess(proc).catch(() => undefined)
  }, timeoutMs)
  try {
    connection = await createAntigravityConnection({
      executable: input.executable,
      env: input.env,
      workdir,
      geminiDir: workdir,
      authMethod: 'oauth-personal',
      onSpawn: (spawned) => {
        proc = spawned
        if (timedOut) void terminateAntigravityProcess(spawned).catch(() => undefined)
      },
    })
    proc = connection.proc
    if (timedOut) throw new Error(`读取 Google Antigravity 模型列表超时（${timeoutMs} 毫秒）`)
    const newSession = await withAntigravityTimeout(
      connection.conn.newSession({ cwd: workdir, mcpServers: [] }),
      'session/new',
      ANTIGRAVITY_ACP_STARTUP_TIMEOUT_MS,
    )
    if (!newSession.sessionId) throw new Error('ACP session/new 未返回 sessionId')
    sessionId = newSession.sessionId
    return await readAntigravityModelCatalogFromSession(
      connection.conn as unknown as AntigravityCatalogConnection,
      sessionId,
      newSession.configOptions,
    )
  } catch (error) {
    if (timedOut)
      throw new Error(`读取 Google Antigravity 模型列表超时（${timeoutMs} 毫秒）`, { cause: error })
    throw error
  } finally {
    clearTimeout(timer)
    // closeSession 失败不掩盖目录读取结果/错误；进程与临时目录始终回收。
    try {
      if (sessionId && connection) {
        await withAntigravityTimeout(
          connection.conn.closeSession({ sessionId }) as unknown as Promise<unknown>,
          'session/close',
          ANTIGRAVITY_ACP_REQUEST_TIMEOUT_MS,
        )
      }
    } catch {
      // best-effort close
    }
    if (proc) {
      try {
        await terminateAntigravityProcess(proc)
      } catch {
        // best-effort process cleanup
      }
    }
    await rm(workdir, { recursive: true, force: true }).catch(() => undefined)
  }
}
