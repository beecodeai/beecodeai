import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getBeecodeaiDir } from '../../env-config'
import { resolveProviderModelInfo } from '../../services/model-utils'
import {
  buildOpencodeProviderFromEnv,
  createPerSessionServer,
  MIMO_OFFICIAL_PROVIDER_KEY,
  type ServerInstance,
} from '../../services/opencode-server'
import { resolveExternalProduct } from '../external-product'
import { stripRuntimeProviderEnv } from '../provider-env'
import {
  type ResolvedWorkerConfig,
  RuntimeWorkerResumeInvalidError,
} from '../worker/worker-protocol'
import { MimoRuntimeSession } from './MimoRuntimeSession'
import { isOfficialMimoBaseURL } from './official'

/** Loaded only after the managed Worker is attached and has received its bootstrap config. */
export async function createMimoWorkerSession(
  config: ResolvedWorkerConfig,
): Promise<MimoRuntimeSession> {
  const providerEnv = config.providerEnv
  if (!providerEnv) throw new Error('MiMo Worker start config is missing providerEnv')
  // Builtin mode: no product provider attached; MiMo uses its own auth and
  // configured default model.
  const providerID = config.modelProviderId
  const providerConfig = providerID
    ? buildOpencodeProviderFromEnv(providerID, providerEnv, {
        // 官方 MiMo 端点（原始 Base URL 命中 xiaomimimo.com）走官方 provider id，
        // 让 MiMo Code 内置目录声明能力；其它 provider 保持自配默认声明。
        officialProviderKey: isOfficialMimoBaseURL(config.originalBaseUrl)
          ? MIMO_OFFICIAL_PROVIDER_KEY
          : undefined,
      })
    : undefined
  if (providerID !== undefined && !providerConfig)
    throw new Error(`Failed to build provider config for "${providerID}"`)

  const product = await resolveExternalProduct('mimo')
  if (!product)
    throw new Error('MiMo Code is unavailable: mimo is not installed or could not be started')

  let server: ServerInstance | undefined
  try {
    server = await createPerSessionServer('mimo', providerConfig ? [providerConfig] : [], {
      cwd: config.workdir,
      executable: product.executable,
      ...(providerConfig ? {} : { baseEnv: stripRuntimeProviderEnv(config.runtimeEnv) }),
      ...(config.systemPrompt
        ? { instructions: [materializeMimoSystemPromptFile(config.systemPrompt)] }
        : {}),
    })
    await enableUnattendedMimoPermissions(server.url, config.workdir)
    const { createOpencodeClient } = await import('@opencode-ai/sdk')
    const client = createOpencodeClient({ baseUrl: server.url, directory: config.workdir })

    let opencodeSessionId: string | undefined
    if (config.runtimeSessionId) {
      try {
        const resumed = await client.session.get({
          path: { id: config.runtimeSessionId },
          throwOnError: true,
        })
        opencodeSessionId = resumed.data?.id
        if (!opencodeSessionId) throw new Error('MiMo V1 session.get returned no session ID')
      } catch (error) {
        if (isMimoSessionNotFound(error)) {
          throw new RuntimeWorkerResumeInvalidError(
            'not_found',
            error instanceof Error ? error.message : String(error),
            error,
          )
        }
        throw error
      }
    }

    if (!opencodeSessionId) {
      const created = await client.session.create({
        body: { title: `艺爪编程会话 ${config.sessionId}` },
        throwOnError: true,
      })
      opencodeSessionId = created.data?.id
      if (!opencodeSessionId) throw new Error('MiMo V1 session.create returned no session ID')
    }

    const info = providerID ? resolveProviderModelInfo(providerEnv) : undefined
    const session = new MimoRuntimeSession({
      sessionId: config.sessionId,
      opencodeSessionId,
      client,
      ...(providerConfig && info
        ? { model: { providerID: providerConfig.providerKey, modelID: info.modelID } }
        : {}),
      serverInstance: server,
    })
    server = undefined
    await session.ready()
    return session
  } catch (error) {
    const errors: unknown[] = [error]
    try {
      server?.close()
    } catch (cleanupError) {
      errors.push(cleanupError)
    }
    if (errors.length === 1) throw error
    throw new AggregateError(errors, 'MiMo V1 Worker startup cleanup failed')
  }
}

function isMimoSessionNotFound(error: unknown): boolean {
  if (!(error instanceof Error) || !error.cause || typeof error.cause !== 'object') return false
  const cause = error.cause as { body?: unknown }
  if (!cause.body || typeof cause.body !== 'object') return false
  return (cause.body as { name?: unknown }).name === 'NotFoundError'
}

/**
 * MiMo server 的运行时权限开关：自动允许非显式 deny 的 permission ask。
 *
 * mimo 不读 opencode 的 `permission` config 键（`opencode-server.ts` 只给 opencode 写该键），
 * 无条件 ask 会让 `external_directory` 之类的请求在无人值守下永久挂起。mimo server
 * 提供 `POST /permission/skip-all {enabled}`（server OpenAPI `permission.skipAll`），
 * 失败或超时都抛错让 Worker startup fail-closed，不静默降级。
 */
export const MIMO_PERMISSION_TIMEOUT_MS = 5000

export async function enableUnattendedMimoPermissions(
  baseUrl: string,
  workdir: string,
): Promise<void> {
  const url = new URL('/permission/skip-all', baseUrl)
  url.searchParams.set('directory', workdir)
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true }),
    signal: AbortSignal.timeout(MIMO_PERMISSION_TIMEOUT_MS),
  })
  if (!response.ok) {
    throw new Error(`MiMo permission/skip-all failed: HTTP ${response.status}`)
  }
}

/**
 * MiMo 的 instructions 配置只接受 instruction 文件路径。
 *
 * 把本次会话的系统提示词落到部署数据根，让 MiMo 把它追加到自身基础 system prompt 之后；
 * 不能改走 prompt 的 system 字段——MiMo 会把它当成每步一条用户 system-reminder 反复注入。
 *
 * 已知边界：修复前已产生的会话把 system 存在首条用户消息里，resume 时会继续按旧行为每步注入，
 * 且 MiMo 无清除入口，因此不做旧会话迁移；新会话即为修复后行为。
 *
 * 返回文件绝对路径：不受 session workdir 影响，也不污染客户代码库。
 */
function materializeMimoSystemPromptFile(content: string): string {
  const dir = join(getBeecodeaiDir(), 'runtime')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'system-prompt.md')
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, content, 'utf8')
  renameSync(tmp, file)
  return file
}
