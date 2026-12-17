import { resolve } from 'node:path'
import {
  AcceptanceInvalidError,
  AcceptanceUnavailableError,
  acceptanceStatus,
} from './acceptance-errors.mjs'
import { writeJsonAtomic } from './evidence-writer.mjs'
import { waitForProductFact } from './product-facts.mjs'
import { buildPrompts } from './prompts.mjs'
import { writeFinalReport } from './report-writer.mjs'
import { readRuntimeInfoWithConvergence } from './runtime-info.mjs'
import { closeActiveSuiteSessions } from './scenario-support.mjs'
import * as closeResume from './scenarios/close-and-resume.mjs'
import * as daemonCrash from './scenarios/daemon-crash-and-resume.mjs'
import * as daemonCrashContinuation from './scenarios/daemon-crash-continuation.mjs'
import * as daemonGracefulContinuation from './scenarios/daemon-graceful-continuation.mjs'
import * as followUp from './scenarios/follow-up-and-tool.mjs'
import * as interrupt from './scenarios/interrupt-and-continue.mjs'
import * as interruptDuringTool from './scenarios/interrupt-during-tool.mjs'
import * as kickoff from './scenarios/kickoff.mjs'
import * as workerCrash from './scenarios/worker-crash-recovery.mjs'
import { generateValidationNumber } from './validation-number.mjs'

const scenarios = Object.freeze([
  kickoff,
  followUp,
  interrupt,
  closeResume,
  // 窗口 B 需要 Verifier 与 Daemon 同机的进程通道，只在 local-source + POSIX 控制机选中。
  interruptDuringTool,
  workerCrash,
  daemonCrash,
  daemonCrashContinuation,
  daemonGracefulContinuation,
])

const PROCESS_CHANNEL_SCENARIOS = Object.freeze(new Set(['interrupt-during-tool']))
const PROCESS_CHANNEL_REASON =
  'process channel unavailable (formal-target / non-POSIX control host)'

const promptKeysByScenario = Object.freeze({
  kickoff: ['kickoff'],
  'follow-up-and-tool': ['followUpFirst', 'followUpSecond'],
  'interrupt-and-continue': ['interrupt', 'interruptContinue'],
  'interrupt-during-tool': ['interruptTool', 'interruptContinue', 'interruptToolRecovery'],
  'close-and-resume': ['closeBefore', 'closeAfter'],
  'worker-crash-recovery': ['workerRemember', 'workerActive', 'workerAfter'],
  'daemon-crash-and-resume': ['daemonRemember', 'daemonActive', 'daemonAfter'],
  'daemon-crash-continuation': ['daemonRemember', 'interrupt'],
  'daemon-graceful-continuation': ['daemonRemember', 'interrupt'],
})

export function selectScenarioNames(profile) {
  if (profile === 'quick') return scenarios.slice(0, 4).map(({ name }) => name)
  if (profile === 'full') return scenarios.map(({ name }) => name)
  throw new Error('Runtime suite profile must be quick or full')
}

export function selectCasePrompts(name, prompts) {
  const keys = promptKeysByScenario[name]
  if (!keys) throw new Error(`Unknown Runtime standard test case: ${name}`)
  return Object.fromEntries(keys.map((key) => [key, prompts[key]]))
}

/**
 * 按 profile 选场景，并剔除当前 target 没有能力执行的场景（记录原因）。
 * 窗口 B 需要 Verifier 与 Daemon 同机的进程通道（local-source + POSIX）。
 */
export function selectRunnableScenarios(profile, { hasProcessChannel }) {
  const selectedNames = new Set(selectScenarioNames(profile))
  const selectedAll = scenarios.filter(({ name }) => selectedNames.has(name))
  const selected = selectedAll.filter(
    ({ name }) => hasProcessChannel || !PROCESS_CHANNEL_SCENARIOS.has(name),
  )
  const excludedScenarios = selectedAll
    .filter(({ name }) => PROCESS_CHANNEL_SCENARIOS.has(name) && !hasProcessChannel)
    .map(({ name }) => ({ name, reason: PROCESS_CHANNEL_REASON }))
  return { selected, excludedScenarios }
}

async function prepareTarget({ client, computerId, fixtureRepoRoot, runtimeType, providerConfig }) {
  let installRequested = false
  const runtime = await waitForProductFact(
    async () => {
      const response = await readRuntimeInfoWithConvergence(client, computerId)
      const item = response.items?.find((candidate) => candidate.type === runtimeType)
      if (!item) {
        throw new AcceptanceUnavailableError(`Target Runtime is not registered: ${runtimeType}`)
      }
      if (item.registered !== true) {
        throw new AcceptanceUnavailableError(
          item.unavailableReason ?? `Target Runtime adapter is not registered: ${runtimeType}`,
        )
      }
      if (item.availability === 'unavailable') {
        if (item.installing) return undefined
        if (installRequested) {
          if (item.error) throw new AcceptanceUnavailableError(item.error)
          return undefined
        }
        if (item.installable) {
          await client.installRuntime(computerId, runtimeType)
          installRequested = true
          return undefined
        }
        throw new AcceptanceUnavailableError(
          item.unavailableReason ?? `Target Runtime is unavailable: ${runtimeType}`,
        )
      }
      return item.availability === 'available' ? item : undefined
    },
    { label: 'Runtime availability' },
  )
  const suffix = `${Date.now()}-${generateValidationNumber()}`
  const provider = await client.createProvider({
    name: `Runtime test provider ${suffix}`,
    apiKey: providerConfig.apiKey,
    anthropicUrl: providerConfig.anthropicUrl,
    openaiUrl: providerConfig.openaiUrl,
    geminiUrl: providerConfig.geminiUrl,
    isSupportResponsesApi: providerConfig.modelApi === 'openai.responses',
    models: [{ id: providerConfig.modelId }],
  })
  if (!Number.isSafeInteger(provider.id)) {
    throw new AcceptanceInvalidError('Provider has no canonical id')
  }
  const agent = await client.createAgent({
    name: `Runtime test agent ${suffix}`,
    computerId,
    runtimeType,
    providerId: provider.id,
    modelId: providerConfig.modelId,
    modelApi: providerConfig.modelApi,
  })
  if (!Number.isSafeInteger(agent.id)) throw new AcceptanceInvalidError('Agent has no canonical id')
  const team = await client.createTeam({ name: `Runtime test team ${suffix}` })
  if (!Number.isSafeInteger(team.id)) throw new AcceptanceInvalidError('Team has no canonical id')
  const repo = await client.createRepo({
    teamId: team.id,
    name: `Runtime test repo ${suffix}`,
    computerId,
    localPath: fixtureRepoRoot,
  })
  if (!Number.isSafeInteger(repo.id)) throw new AcceptanceInvalidError('Repo has no canonical id')
  return {
    runtime,
    providerId: provider.id,
    agentId: agent.id,
    repoId: repo.id,
  }
}

function safeError(error) {
  return error instanceof Error ? error.message : String(error)
}

export async function runScenarioCase({
  scenario,
  context,
  prompts,
  caseStarted = Date.now(),
  now = Date.now,
  closeSessions = closeActiveSuiteSessions,
}) {
  let facts
  const failures = []
  let cleanupFailed = false
  const executionState = {
    promptSubmitted: false,
    runtimeControlEntered: false,
  }
  const caseContext = { ...context, executionState }
  try {
    facts = await scenario.run(caseContext, prompts)
  } catch (error) {
    failures.push({
      status: acceptanceStatus(error),
      message: safeError(error),
    })
  }
  try {
    await closeSessions(caseContext)
  } catch (error) {
    cleanupFailed = true
    failures.push({
      status: 'failed',
      message: `Session cleanup failed: ${safeError(error)}`,
    })
  }

  const endedAt = now()
  const status = cleanupFailed
    ? 'failed'
    : aggregateStatus(failures.map((failure) => failure.status))
  const evidence = {
    schemaVersion: 2,
    name: scenario.name,
    status,
    ...executionState,
    startedAt: new Date(caseStarted).toISOString(),
    endedAt: new Date(endedAt).toISOString(),
    validationNumbers: [context.first, context.second].filter(Number.isSafeInteger),
    prompts: selectCasePrompts(scenario.name, prompts),
    ...(status === 'passed'
      ? { facts }
      : { error: failures.map((failure) => failure.message).join('; ') }),
  }
  return {
    evidence,
    result: {
      name: scenario.name,
      status,
      durationMs: endedAt - caseStarted,
      ...executionState,
      ...(status !== 'passed' ? { error: evidence.error } : {}),
    },
  }
}

const STATUS_PRIORITY = Object.freeze({
  passed: 0,
  failed: 1,
  unavailable: 2,
  invalid: 3,
})

export function aggregateStatus(statuses) {
  return statuses.reduce(
    (current, status) => (STATUS_PRIORITY[status] > STATUS_PRIORITY[current] ? status : current),
    'passed',
  )
}

/**
 * 报告里的 target：带上 daemon 实际解析到的引擎版本。
 *
 * 每日兼容性检测要据此判断「测的到底是不是最新版」，而不是去猜目标里没有的字段。
 * 版本取不到（Runtime 未注册等 setup 失败）时不写该字段。
 */
export function reportTarget(target, runtime) {
  return {
    ...target,
    ...(runtime?.version === undefined ? {} : { runtimeVersion: runtime.version }),
  }
}

function summarize(results) {
  const summary = {
    passed: 0,
    failed: 0,
    unavailable: 0,
    invalid: 0,
    total: results.length,
  }
  for (const result of results) summary[result.status] += 1
  return summary
}

export async function runRuntimeSuite(options) {
  const startedAt = new Date().toISOString()
  const sensitiveValues = Object.values(options.providerConfig.env)
  let target
  let setup = { status: 'passed' }
  try {
    target = await prepareTarget(options)
  } catch (error) {
    setup = {
      status: acceptanceStatus(error),
      error: safeError(error),
    }
  }
  const targetWithVersion = reportTarget(options.target, target?.runtime)
  if (!target) {
    const report = {
      schemaVersion: 2,
      suiteVersion: '2',
      verifierRevision: options.verifierRevision,
      target: targetWithVersion,
      status: setup.status,
      setup,
      summary: summarize([]),
      runtimeType: options.runtimeType,
      profile: options.profile,
      startedAt,
      endedAt: new Date().toISOString(),
      excludedScenarios: [],
      cases: [],
    }
    const paths = await writeFinalReport(options.reportRoot, report, {
      sensitiveValues,
    })
    return { report, paths }
  }
  const context = { ...options, ...target }
  const hasProcessChannel =
    options.target?.mode === 'local-source' && process.platform !== 'win32'
  const { selected, excludedScenarios } = selectRunnableScenarios(options.profile, {
    hasProcessChannel,
  })
  const results = []

  for (const [index, scenario] of selected.entries()) {
    const caseStarted = Date.now()
    const first = generateValidationNumber()
    const second = generateValidationNumber()
    const prompts = buildPrompts({ agentId: target.agentId, first, second })
    const caseContext = { ...context, first, second }
    const { evidence, result } = await runScenarioCase({
      scenario,
      context: caseContext,
      prompts,
      caseStarted,
    })
    results.push(result)
    await writeJsonAtomic(
      resolve(
        options.reportRoot,
        'cases',
        `${String(index + 1).padStart(2, '0')}-${scenario.name}.json`,
      ),
      evidence,
      { sensitiveValues },
    )
  }

  const report = {
    schemaVersion: 2,
    suiteVersion: '2',
    verifierRevision: options.verifierRevision,
    target: targetWithVersion,
    status: aggregateStatus(results.map((result) => result.status)),
    setup,
    summary: summarize(results),
    runtimeType: options.runtimeType,
    profile: options.profile,
    startedAt,
    endedAt: new Date().toISOString(),
    excludedScenarios,
    cases: results,
  }
  const paths = await writeFinalReport(options.reportRoot, report, {
    sensitiveValues,
  })
  return { report, paths }
}
