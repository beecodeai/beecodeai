import { readFile } from 'node:fs/promises'
import {
  MANAGED_RUNTIME_MANIFEST,
  type ManagedRuntimeType,
} from '../../runtime/managed-runtime-manifest'
import { parseAcceptanceEnv } from './preflight.js'

export interface AcceptanceProviderProfile {
  id: string
  env: Record<string, string>
}

export interface AcceptanceProviderProfiles {
  anthropic: AcceptanceProviderProfile
  openai: AcceptanceProviderProfile
  openaiResponses: AcceptanceProviderProfile
}

type Rpc = (
  serverUrl: string,
  method: string,
  params: Record<string, unknown>,
) => Promise<Record<string, unknown>>

export async function loadAcceptanceProviderProfiles(
  envFile: string,
  read = (path: string) => readFile(path, 'utf8'),
): Promise<AcceptanceProviderProfiles> {
  const secrets = parseAcceptanceEnv(await read(envFile))
  const anthropicModel = 'deepseek-v4-pro[1m]'
  return {
    anthropic: {
      id: 'acc-anthropic',
      env: {
        ANTHROPIC_AUTH_TOKEN: secrets.ACCEPTANCE_ANTHROPIC_API_KEY,
        ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
        ANTHROPIC_MODEL: anthropicModel,
        ANTHROPIC_DEFAULT_SONNET_MODEL: anthropicModel,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: anthropicModel.replace('pro', 'flash'),
        ANTHROPIC_DEFAULT_OPUS_MODEL: anthropicModel,
      },
    },
    openai: {
      id: 'acc-openai',
      env: {
        OPENAI_API_KEY: secrets.ACCEPTANCE_OPENAI_API_KEY,
        OPENAI_BASE_URL: 'https://api.deepseek.com/v1',
        OPENAI_MODEL: 'deepseek-v4-pro[1m]',
      },
    },
    openaiResponses: {
      id: 'acc-response',
      env: {
        OPENAI_API_KEY: secrets.ACCEPTANCE_OPENAI_RESPONSE_API_KEY,
        OPENAI_BASE_URL: 'https://token-plan-cn.xiaomimimo.com/v1',
        OPENAI_MODEL: 'mimo-v2.5-pro[1m]',
      },
    },
  }
}

function assertSelfTestResult(
  runtimeType: ManagedRuntimeType,
  body: Record<string, unknown>,
): asserts body is Record<string, unknown> & {
  ok: true
  agentComment: string
  durationMs: number
  taskId: number
  sessionId: string
  commentObserved: true
  turnCompleted: true
  terminalClosed: true
  statusAcked: true
  relayDrained: true
  daemonCleaned: true
  hiddenRecordsDeleted: true
} {
  if (
    body.ok !== true ||
    typeof body.agentComment !== 'string' ||
    !body.agentComment ||
    typeof body.durationMs !== 'number' ||
    body.durationMs <= 0 ||
    typeof body.taskId !== 'number' ||
    !Number.isSafeInteger(body.taskId) ||
    body.taskId <= 0 ||
    typeof body.sessionId !== 'string' ||
    !body.sessionId ||
    body.commentObserved !== true ||
    body.turnCompleted !== true ||
    body.terminalClosed !== true ||
    body.statusAcked !== true ||
    body.relayDrained !== true ||
    body.daemonCleaned !== true ||
    body.hiddenRecordsDeleted !== true
  ) {
    throw new Error(`Managed Runtime self-test returned an invalid outcome: ${runtimeType}`)
  }
}

export async function runManagedRuntimeSelfTests({
  serverUrl,
  computerId,
  runtimeTypes,
  profiles,
  rpc,
}: {
  serverUrl: string
  computerId: string
  runtimeTypes: ManagedRuntimeType[]
  profiles: AcceptanceProviderProfiles
  rpc: Rpc
}): Promise<{
  runtimeTypes: ManagedRuntimeType[]
  results: Array<{
    runtimeType: ManagedRuntimeType
    ok: true
    durationMs: number
    taskId: number
    sessionId: string
    commentObserved: true
    turnCompleted: true
    terminalClosed: true
    statusAcked: true
    relayDrained: true
    daemonCleaned: true
    hiddenRecordsDeleted: true
  }>
}> {
  const requiredProfileNames = [
    ...new Set(
      runtimeTypes.map(
        (runtimeType) => MANAGED_RUNTIME_MANIFEST[runtimeType].acceptance.providerProfile,
      ),
    ),
  ]
  for (const profileName of requiredProfileNames) {
    const profile = profiles[profileName]
    await rpc(serverUrl, 'modelProvider/create', { id: profile.id, env: profile.env })
  }

  const results = []
  for (const runtimeType of runtimeTypes) {
    const profileName = MANAGED_RUNTIME_MANIFEST[runtimeType].acceptance.providerProfile
    const agentId = `acceptance-${runtimeType}`
    await rpc(serverUrl, 'agent/create', {
      id: agentId,
      computerId,
      runtimeType,
      providerId: profiles[profileName].id,
    })
    let body: Record<string, unknown>
    try {
      body = await rpc(serverUrl, 'agent/selfTest', { agentId })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown error'
      throw new Error(`Managed Runtime self-test failed (${runtimeType}): ${message}`, {
        cause: error,
      })
    }
    assertSelfTestResult(runtimeType, body)
    results.push({
      runtimeType,
      ok: true as const,
      durationMs: body.durationMs,
      taskId: body.taskId,
      sessionId: body.sessionId,
      commentObserved: body.commentObserved,
      turnCompleted: body.turnCompleted,
      terminalClosed: body.terminalClosed,
      statusAcked: body.statusAcked,
      relayDrained: body.relayDrained,
      daemonCleaned: body.daemonCleaned,
      hiddenRecordsDeleted: body.hiddenRecordsDeleted,
    })
  }
  return { runtimeTypes: [...runtimeTypes], results }
}
