import { readFile } from 'node:fs/promises'
import {
  MANAGED_RUNTIME_MANIFEST,
  type ManagedRuntimeType,
} from '../../runtime/managed-runtime-manifest'
import { LIFECYCLE_SCENARIOS, type LifecycleEvidence } from './lifecycle-matrix.js'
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

function buildInitialLifecycleEvidence(selfTestCompleted = true): LifecycleEvidence {
  return Object.fromEntries(
    LIFECYCLE_SCENARIOS.map((scenario) => [
      scenario,
      selfTestCompleted &&
        (scenario === 'startup' || scenario === 'firstTurn' || scenario === 'close'),
    ]),
  ) as LifecycleEvidence
}

export async function loadAcceptanceProviderProfiles(
  envFile: string,
  read = (path: string) => readFile(path, 'utf8'),
): Promise<AcceptanceProviderProfiles> {
  const secrets = parseAcceptanceEnv(await read(envFile))
  const required = (name: string): string => {
    const value = secrets[name as keyof typeof secrets]
    if (!value) throw new Error(`Acceptance env key is missing: ${name}`)
    return value
  }
  const anthropicModel = required('ACCEPTANCE_ANTHROPIC_MODEL')
  return {
    anthropic: {
      id: 'acc-anthropic',
      env: {
        ANTHROPIC_AUTH_TOKEN: secrets.ACCEPTANCE_ANTHROPIC_API_KEY,
        ANTHROPIC_BASE_URL: required('ACCEPTANCE_ANTHROPIC_BASE_URL'),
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
        OPENAI_BASE_URL: required('ACCEPTANCE_OPENAI_BASE_URL'),
        OPENAI_MODEL: required('ACCEPTANCE_OPENAI_MODEL'),
      },
    },
    openaiResponses: {
      id: 'acc-response',
      env: {
        OPENAI_API_KEY: secrets.ACCEPTANCE_OPENAI_RESPONSE_API_KEY,
        OPENAI_BASE_URL: required('ACCEPTANCE_OPENAI_RESPONSE_BASE_URL'),
        OPENAI_MODEL: required('ACCEPTANCE_OPENAI_RESPONSE_MODEL'),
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
  sessionId: number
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
    typeof body.sessionId !== 'number' ||
    !Number.isSafeInteger(body.sessionId) ||
    body.sessionId <= 0 ||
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
  performSelfTest = true,
}: {
  serverUrl: string
  computerId: number
  runtimeTypes: ManagedRuntimeType[]
  profiles: AcceptanceProviderProfiles
  rpc: Rpc
  performSelfTest?: boolean
}): Promise<{
  runtimeTypes: ManagedRuntimeType[]
  results: Array<{
    runtimeType: ManagedRuntimeType
    ok: true
    agentId: number
    selfTest: 'completed' | 'skipped-git-worktree-required' | 'not-run-formal'
    durationMs?: number
    taskId?: number
    sessionId?: number
    commentObserved?: true
    turnCompleted?: true
    terminalClosed?: true
    statusAcked?: true
    relayDrained?: true
    daemonCleaned?: true
    hiddenRecordsDeleted?: true
    lifecycle: LifecycleEvidence
  }>
}> {
  const requiredProfileNames = [
    ...new Set(
      runtimeTypes.map(
        (runtimeType) => MANAGED_RUNTIME_MANIFEST[runtimeType].acceptance.providerProfile,
      ),
    ),
  ]
  const providerIds = new Map<string, number>()
  for (const profileName of requiredProfileNames) {
    const profile = profiles[profileName]
    const provider = await rpc(serverUrl, 'modelProvider/create', {
      name: profile.id,
      env: profile.env,
    })
    if (typeof provider.id !== 'number' || !Number.isSafeInteger(provider.id) || provider.id <= 0)
      throw new Error(`modelProvider/create returned invalid id: ${profileName}`)
    providerIds.set(profileName, provider.id)
  }

  const results = []
  for (const runtimeType of runtimeTypes) {
    const profileName = MANAGED_RUNTIME_MANIFEST[runtimeType].acceptance.providerProfile
    const providerId = providerIds.get(profileName)
    if (!providerId) throw new Error(`Missing provider ID: ${profileName}`)
    const agent = await rpc(serverUrl, 'agent/create', {
      name: `Acceptance ${runtimeType}`,
      computerId,
      runtimeType,
      providerId,
    })
    if (typeof agent.id !== 'number' || !Number.isSafeInteger(agent.id) || agent.id <= 0)
      throw new Error(`agent/create returned invalid id: ${runtimeType}`)
    const agentId = agent.id
    if (!performSelfTest) {
      results.push({
        runtimeType,
        ok: true as const,
        agentId,
        selfTest: 'not-run-formal' as const,
        lifecycle: buildInitialLifecycleEvidence(false),
      })
      continue
    }
    if (runtimeType === 'opencode') {
      results.push({
        runtimeType,
        ok: true as const,
        agentId,
        selfTest: 'skipped-git-worktree-required' as const,
        lifecycle: buildInitialLifecycleEvidence(false),
      })
      continue
    }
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
      selfTest: 'completed' as const,
      durationMs: body.durationMs,
      taskId: body.taskId,
      sessionId: body.sessionId,
      agentId,
      commentObserved: body.commentObserved,
      turnCompleted: body.turnCompleted,
      terminalClosed: body.terminalClosed,
      statusAcked: body.statusAcked,
      relayDrained: body.relayDrained,
      daemonCleaned: body.daemonCleaned,
      hiddenRecordsDeleted: body.hiddenRecordsDeleted,
      lifecycle: buildInitialLifecycleEvidence(),
    })
  }
  return { runtimeTypes: [...runtimeTypes], results }
}
