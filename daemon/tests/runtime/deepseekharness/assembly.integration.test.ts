import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  probeDeepSeekHarnessAssembly,
  resolveInstalledSystemPromptApi,
} from '../../../scripts/deepseekharness-verify/assembly-probe'
import { OFFICIAL_DEEPSEEK_MESSAGES_BASE } from '../../../src/runtime/deepseekharness/config'
import { resolveDeepSeekHarnessProduct } from '../../../src/runtime/deepseekharness/version'
import { resolveExternalProduct } from '../../../src/runtime/external-product'

/**
 * Assembly-level regression for the launch patch: the deployment rules must
 * reach the provider request as a system message, on whatever DSH version is
 * installed. The assertion reads the request a local mock provider captured, so
 * no real model or token is involved and the mock cannot fake delivery.
 *
 * Repro for the original #43424 bug: the negative carriers below register the
 * rules variable but never reference it (and, historically, referenced it from
 * a `persona` key the plugin no longer reads). Their marker must be absent.
 */

const NATIVE_TOOLS = ['bash', 'read', 'write', 'edit']
const PROBE_TIMEOUT_MS = 120_000

// Engine resolution defaults to the deployment data root; set it before the
// top-level resolve so this real-dsh test is not silently skipped.
const beecodeaiDir = mkdtempSync(join(tmpdir(), 'beecodeai-dsh-assembly-'))
process.env.BEECODEAI_DIR = beecodeaiDir

let skipReason: string | undefined
const product = await resolveDeepSeekHarnessProduct().catch((error: unknown) => {
  skipReason = error instanceof Error ? error.message : String(error)
  return undefined
})
if (!product) skipReason ??= 'dsh is not installed'
const installedApi = product ? await resolveInstalledSystemPromptApi(product.executable) : undefined
if (skipReason) {
  // Explicit, visible skip; never a silent pass.
  console.warn(`[deepseekharness assembly] skipped: ${skipReason}`)
} else {
  console.warn(
    `[deepseekharness assembly] dsh=${product?.version} systemPromptPackage=${installedApi?.packagePath ?? 'unresolved'} keys=${installedApi?.declaredKeys.join(',') ?? 'unknown'}`,
  )
}

afterAll(async () => {
  await rm(beecodeaiDir, { recursive: true, force: true })
})

function probe(
  marker: string,
  carrier: 'plugin' | 'unreferenced-variable' | 'legacy-persona',
  options: {
    toolsMode?: 'native' | 'ptc'
    reasoningEffort?: string
    officialDeepSeekRoute?: boolean
  } = {},
) {
  const { toolsMode, reasoningEffort, officialDeepSeekRoute } = options
  const effortOffset = reasoningEffort === 'low' ? 1 : reasoningEffort === 'high' ? 2 : 0
  return probeDeepSeekHarnessAssembly({
    taskId: 43427,
    sessionId:
      9400 +
      (carrier === 'plugin' ? 1 : carrier === 'unreferenced-variable' ? 2 : 3) +
      (toolsMode === 'ptc' ? 10 : toolsMode === 'native' ? 20 : 0) +
      (officialDeepSeekRoute === true ? 100 : 0) +
      effortOffset,
    workdir: process.cwd(),
    systemPrompt: [
      `When asked, reply exactly ${marker}.`,
      'Preserve this literal text: {{EXAMPLE}}.',
    ].join('\n'),
    providerEnv: {
      OPENAI_API_KEY: 'mock-key',
      OPENAI_BASE_URL: 'http://127.0.0.1:1/v1',
      OPENAI_MODEL: 'mock-model',
    },
    modelApi: 'openai.chat',
    executable: product?.executable ?? '',
    nodeExecutable: product?.nodeExecutable ?? 'node',
    carrier,
    ...(toolsMode === undefined ? {} : { toolsMode }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(officialDeepSeekRoute === true ? { officialDeepSeekRoute: true } : {}),
  })
}

describe('DeepSeek Harness assembly', () => {
  it.skipIf(!product)(
    'pins the official DeepSeek Messages base to the bundled adapter default',
    async () => {
      const requireFromDsh = createRequire(realpathSync(product!.executable))
      const entry = requireFromDsh.resolve('@deepseek-ai/dsh-llm-deepseek')
      const source = await readFile(entry, 'utf8')
      const match = source.match(/PUBLIC_BASE_URL = "([^"]+)"/u)
      console.warn(
        `[deepseekharness assembly] dsh-llm-deepseek PUBLIC_BASE_URL=${match?.[1] ?? 'unresolved'}`,
      )
      expect(match?.[1]).toBe(OFFICIAL_DEEPSEEK_MESSAGES_BASE)
    },
  )

  it.skipIf(!product)(
    'delivers the deployment rules and the native tool set when native mode is selected',
    async () => {
      const marker = `DSH_SYSTEM_${randomUUID()}`
      const absent = `DSH_ABSENT_${randomUUID()}`
      const result = await probe(marker, 'plugin', { toolsMode: 'native' })
      const node = await resolveExternalProduct('node').catch(() => undefined)
      console.warn(
        `[deepseekharness assembly] dsh=${product?.version} node=${node?.version ?? 'unknown'} tools=${result.toolNames.length}`,
      )

      expect(result.providerRequestCount).toBeGreaterThan(0)
      expect(result.stopReason).toBe('completed')
      // The deployment rules must be present in the system message.
      expect(result.systemText).toContain(marker)
      // Literal `{{...}}` in the rules survives (variable values are not rescanned by DSH).
      expect(result.systemText).toContain('{{EXAMPLE}}')
      // Our template reference and DSH's own built-in placeholders are resolved.
      expect(result.systemText).not.toContain('{{beecodeai_system_prompt}}')
      expect(result.systemText).not.toContain('{{model}}')
      expect(result.systemText).not.toContain('{{cwd}}')
      // The built-in model-name and directory values are still present because
      // we no longer replace the `system-prompt` config. Assert the resolved
      // values, not the surrounding prose or their relative order. Through DSH
      // 0.2.0 the directory is a `{{cwd}}` persona suffix in the system prompt;
      // 0.2.1 moved it to required user-role runtime context
      // (`Current working directory: ...`), so assert both transports.
      expect(result.systemText).toContain('mock-model')
      const combinedContext = `${result.systemText}\n${result.userText}`
      expect(combinedContext).toContain(process.cwd())
      // Guard against matching the path in unrelated user text (workspace
      // reminders / skills): when the system prompt has no directory, the
      // user-role runtime context must be present with its label.
      if (!result.systemText.includes(process.cwd())) {
        expect(result.userText).toContain('Current working directory:')
      }
      // Non-vacuity: a marker that was never sent must not appear.
      expect(result.systemText).not.toContain(absent)
      // Native mode presents the native schemas and no `run_code`.
      for (const tool of NATIVE_TOOLS) expect(result.toolNames).toContain(tool)
      expect(result.toolNames).not.toContain('run_code')
    },
    PROBE_TIMEOUT_MS,
  )

  it.skipIf(!product)(
    'exposes only run_code when no tools mode is selected (NULL ≡ PTC)',
    async () => {
      const marker = `DSH_DEFAULT_${randomUUID()}`
      const result = await probe(marker, 'plugin')

      expect(result.providerRequestCount).toBeGreaterThan(0)
      expect(result.stopReason).toBe('completed')
      expect(result.systemText).toContain(marker)
      expect(result.toolNames).toEqual(['run_code'])
    },
    PROBE_TIMEOUT_MS,
  )

  it.skipIf(!product)(
    'exposes only run_code when PTC mode is selected',
    async () => {
      const marker = `DSH_PTC_${randomUUID()}`
      const result = await probe(marker, 'plugin', { toolsMode: 'ptc' })

      expect(result.providerRequestCount).toBeGreaterThan(0)
      expect(result.stopReason).toBe('completed')
      expect(result.systemText).toContain(marker)
      // `tools.mode: ptc` presents exactly one transport: run_code + generated SDK.
      expect(result.toolNames).toEqual(['run_code'])
    },
    PROBE_TIMEOUT_MS,
  )

  it.skipIf(!product)(
    'reports no delivery when the rules variable is never referenced',
    async () => {
      const marker = `DSH_UNREFERENCED_${randomUUID()}`
      const result = await probe(marker, 'unreferenced-variable')

      expect(result.stopReason).toBe('completed')
      expect(result.systemText).not.toContain(marker)
    },
    PROBE_TIMEOUT_MS,
  )

  it.skipIf(!product || !installedApi || installedApi.declaredKeys.includes('persona'))(
    'does not deliver the legacy persona carrier once the schema drops the persona key',
    async () => {
      const marker = `DSH_LEGACY_${randomUUID()}`
      const result = await probe(marker, 'legacy-persona')

      expect(result.stopReason).toBe('completed')
      expect(result.systemText).not.toContain(marker)
    },
    PROBE_TIMEOUT_MS,
  )

  it.skipIf(!product || !installedApi)(
    'keeps the installed system-prompt section API available',
    () => {
      expect(installedApi?.hasSection).toBe(true)
      expect(installedApi?.hasVariable).toBe(true)
      // Guard against a degenerate resolution: the declared key set must still
      // contain at least one long-lived key (also see the printed key list).
      expect(
        installedApi?.declaredKeys.some((key) =>
          ['includeHarnessIdentity', 'includeRuntimeContext', 'toolOrder'].includes(key),
        ),
      ).toBe(true)
    },
  )

  it('reports no installed API when the dsh executable cannot be introspected', async () => {
    expect(await resolveInstalledSystemPromptApi('/nonexistent/dsh')).toBeUndefined()
  })

  it.skipIf(!product)(
    'honors the selected reasoning effort on the pi-ai route and sends none by default',
    async () => {
      // No selection: the patch must stay byte-identical to before the feature,
      // so the provider must receive neither `reasoning_effort` nor `thinking`.
      const fallback = await probe(`DSH_PI_DEFAULT_${randomUUID()}`, 'plugin')
      expect(fallback.providerReasoningEffort).toBeNull()
      expect(fallback.providerThinking).toBeNull()

      const low = await probe(`DSH_PI_LOW_${randomUUID()}`, 'plugin', {
        reasoningEffort: 'low',
      })
      expect(low.providerReasoningEffort).toBe('low')

      const max = await probe(`DSH_PI_MAX_${randomUUID()}`, 'plugin', {
        reasoningEffort: 'max',
      })
      expect(max.providerReasoningEffort).toBe('max')
    },
    PROBE_TIMEOUT_MS,
  )

  it.skipIf(!product)(
    'honors the selected reasoning effort on the official route and keeps high by default',
    async () => {
      const fallback = await probe(`DSH_OFFICIAL_DEFAULT_${randomUUID()}`, 'plugin', {
        officialDeepSeekRoute: true,
      })
      expect(fallback.providerReasoningEffort).toBe('high')
      expect(fallback.providerThinking).toEqual({ type: 'enabled' })

      const low = await probe(`DSH_OFFICIAL_LOW_${randomUUID()}`, 'plugin', {
        officialDeepSeekRoute: true,
        reasoningEffort: 'low',
      })
      expect(low.providerReasoningEffort).toBe('low')
      expect(low.providerThinking).toEqual({ type: 'enabled' })
    },
    PROBE_TIMEOUT_MS,
  )
})
