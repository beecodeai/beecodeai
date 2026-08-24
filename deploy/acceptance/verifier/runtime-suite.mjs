import { resolve } from 'node:path'
import { writeJsonAtomic } from './evidence-writer.mjs'
import { buildPrompts } from './prompts.mjs'
import { writeFinalReport } from './report-writer.mjs'
import { generateValidationNumber } from './validation-number.mjs'
import { waitForProductFact } from './product-facts.mjs'
import { closeActiveSuiteSessions } from './scenario-support.mjs'
import * as kickoff from './scenarios/kickoff.mjs'
import * as followUp from './scenarios/follow-up-and-tool.mjs'
import * as interrupt from './scenarios/interrupt-and-continue.mjs'
import * as closeResume from './scenarios/close-and-resume.mjs'
import * as workerCrash from './scenarios/worker-crash-recovery.mjs'
import * as daemonCrash from './scenarios/daemon-crash-and-resume.mjs'

const scenarios = Object.freeze([
  kickoff,
  followUp,
  interrupt,
  closeResume,
  workerCrash,
  daemonCrash,
])

export function selectScenarioNames(profile) {
  if (profile === 'quick') return scenarios.slice(0, 4).map(({ name }) => name)
  if (profile === 'full') return scenarios.map(({ name }) => name)
  throw new Error('Runtime suite profile must be quick or full')
}

async function prepareTarget({ client, computerId, fixtureRepoRoot, runtimeType, providerConfig }) {
  const runtime = await waitForProductFact(
    async () => {
      const response = await client.runtimeInfo(computerId)
      const item = response.items?.find((candidate) => candidate.type === runtimeType)
      if (!item) throw new Error(`Target Runtime is not registered: ${runtimeType}`)
      if (item.availability === 'unavailable') {
        throw new Error(item.unavailableReason ?? `Target Runtime is unavailable: ${runtimeType}`)
      }
      return item.availability === 'available' ? item : undefined
    },
    { label: 'Runtime availability' },
  )
  const suffix = `${Date.now()}-${generateValidationNumber()}`
  const provider = await client.createProvider({
    name: `Runtime test provider ${suffix}`,
    env: providerConfig.env,
  })
  if (!Number.isSafeInteger(provider.id)) throw new Error('Provider has no canonical id')
  const agent = await client.createAgent({
    name: `Runtime test agent ${suffix}`,
    computerId,
    runtimeType,
    providerId: provider.id,
  })
  if (!Number.isSafeInteger(agent.id)) throw new Error('Agent has no canonical id')
  const repo = await client.createRepo({
    name: `Runtime test repo ${suffix}`,
    computerId,
    localPath: fixtureRepoRoot,
  })
  if (!Number.isSafeInteger(repo.id)) throw new Error('Repo has no canonical id')
  return { runtime, providerId: provider.id, agentId: agent.id, repoId: repo.id }
}

function safeError(error) {
  return error instanceof Error ? error.message : String(error)
}

export async function runRuntimeSuite(options) {
  const startedAt = new Date().toISOString()
  const target = await prepareTarget(options)
  const context = { ...options, ...target }
  const selectedNames = new Set(selectScenarioNames(options.profile))
  const selected = scenarios.filter(({ name }) => selectedNames.has(name))
  const results = []

  for (const [index, scenario] of selected.entries()) {
    const caseStarted = Date.now()
    const first = generateValidationNumber()
    const second = generateValidationNumber()
    const prompts = buildPrompts({ agentId: target.agentId, first, second })
    const caseContext = { ...context, first, second }
    let evidence
    try {
      evidence = {
        schemaVersion: 1,
        name: scenario.name,
        status: 'passed',
        startedAt: new Date(caseStarted).toISOString(),
        endedAt: new Date().toISOString(),
        validationNumbers: [first, second],
        prompts,
        facts: await scenario.run(caseContext, prompts),
      }
      results.push({ name: scenario.name, status: 'passed', durationMs: Date.now() - caseStarted })
    } catch (error) {
      const message = safeError(error)
      evidence = {
        schemaVersion: 1,
        name: scenario.name,
        status: 'failed',
        startedAt: new Date(caseStarted).toISOString(),
        endedAt: new Date().toISOString(),
        validationNumbers: [first, second],
        prompts,
        error: message,
      }
      results.push({
        name: scenario.name,
        status: 'failed',
        durationMs: Date.now() - caseStarted,
        error: message,
      })
      await writeJsonAtomic(
        resolve(options.reportRoot, 'cases', `${String(index + 1).padStart(2, '0')}-${scenario.name}.json`),
        evidence,
      )
      await closeActiveSuiteSessions(caseContext)
      continue
    }
    await writeJsonAtomic(
      resolve(options.reportRoot, 'cases', `${String(index + 1).padStart(2, '0')}-${scenario.name}.json`),
      evidence,
    )
  }

  const report = {
    schemaVersion: 1,
    suiteVersion: '1',
    verifierRevision: options.verifierRevision,
    status: results.every((result) => result.status === 'passed') ? 'passed' : 'failed',
    runtimeType: options.runtimeType,
    profile: options.profile,
    startedAt,
    endedAt: new Date().toISOString(),
    cases: results,
  }
  const paths = await writeFinalReport(options.reportRoot, report)
  return { report, paths }
}
