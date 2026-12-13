import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ENGINE_INSTALL_CATALOG } from '../src/runtime/engine-install-catalog'
import { resolveExternalProduct } from '../src/runtime/external-product'
import { getLoginEnvironment } from '../src/services/login-shell'
import {
  probeDeepSeekHarnessAssembly,
  resolveInstalledSystemPromptApi,
} from './deepseekharness-verify/assembly-probe'

/**
 * Upgrade-compatibility probe: install the requested DSH release into an
 * isolated prefix and run the assembly assertion against it, so a new DSH
 * version that stops delivering our rules fails loudly here instead of quietly
 * degrading every session.
 *
 * Defaults to the catalog's DSH spec (npm `next`; DSH publishes rc/beta there);
 * override with DSH_VERIFY_SPEC, e.g.
 *   DSH_VERIFY_SPEC=@deepseek-ai/dsh@latest bun scripts/verify-deepseekharness-latest.ts
 */

const NATIVE_TOOLS = ['bash', 'read', 'write', 'edit']
const dsh = ENGINE_INSTALL_CATALOG.deepseekharness
if (dsh.kind !== 'npm') throw new Error('DSH catalog entry must be npm')
const spec = process.env.DSH_VERIFY_SPEC?.trim() || `${dsh.package}@${dsh.version.default}`
const cwd = process.cwd()
const env = await getLoginEnvironment(cwd)
const temp = await mkdtemp(join(tmpdir(), 'beecodeai-dsh-latest-'))
process.env.BEECODEAI_DIR = join(temp, 'data')

try {
  const install = spawnSync(
    'npm',
    [
      'install',
      '--global',
      '--prefix',
      temp,
      '--no-fund',
      '--no-audit',
      '--loglevel',
      'error',
      spec,
    ],
    { env, encoding: 'utf8', timeout: 600_000 },
  )
  assert.equal(install.status, 0, `npm install ${spec} failed:\n${install.stderr}`)

  const executable = process.platform === 'win32' ? join(temp, 'dsh.cmd') : join(temp, 'bin', 'dsh')
  const versionResult = spawnSync(executable, ['--version'], {
    env,
    encoding: 'utf8',
    timeout: 30_000,
  })
  assert.equal(versionResult.status, 0, `${executable} --version failed:\n${versionResult.stderr}`)
  const dshVersion = versionResult.stdout.trim()
  const node = await resolveExternalProduct('node', { cwd, resolvedEnv: env })
  assert(node, 'node is unavailable')
  const api = await resolveInstalledSystemPromptApi(executable)
  assert(api, 'could not resolve the installed @deepseek-ai/dsh-system-prompt package')
  assert(
    api.hasSection && api.hasVariable,
    'installed systemPrompt service lost section()/variable()',
  )

  const providerEnv = {
    OPENAI_API_KEY: 'mock-key',
    OPENAI_BASE_URL: 'http://127.0.0.1:1/v1',
    OPENAI_MODEL: 'mock-model',
  }
  const probe = (
    marker: string,
    carrier: 'plugin' | 'legacy-persona',
    toolsMode?: 'native' | 'ptc',
  ) =>
    probeDeepSeekHarnessAssembly({
      taskId: 43427,
      sessionId:
        (carrier === 'plugin' ? 9501 : 9502) +
        (toolsMode === 'ptc' ? 10 : toolsMode === 'native' ? 20 : 0),
      workdir: cwd,
      systemPrompt: [
        `When asked, reply exactly ${marker}.`,
        'Preserve this literal text: {{EXAMPLE}}.',
      ].join('\n'),
      providerEnv,
      modelApi: 'openai.chat',
      executable,
      nodeExecutable: node.executable,
      carrier,
      dshVersion,
      ...(toolsMode === undefined ? {} : { toolsMode }),
    })

  const marker = `DSH_LATEST_${randomUUID()}`
  const delivered = await probe(marker, 'plugin')
  assert(delivered.providerRequestCount > 0, 'no provider request was captured')
  assert(delivered.stopReason === 'completed', `unexpected stopReason ${delivered.stopReason}`)
  assert(
    delivered.systemText.includes(marker),
    'deployment rules did not reach the provider request',
  )
  assert(
    delivered.systemText.includes('{{EXAMPLE}}'),
    'literal {{...}} in the rules was not preserved',
  )
  assert(
    !delivered.systemText.includes('{{beecodeai_system_prompt}}'),
    'unresolved {{beecodeai_system_prompt}} reference',
  )
  assert(
    delivered.toolNames.length === 1 && delivered.toolNames[0] === 'run_code',
    `the default tools mode must be PTC and expose only run_code, got ${delivered.toolNames.join(',')}`,
  )

  const nativeMarker = `DSH_NATIVE_${randomUUID()}`
  const native = await probe(nativeMarker, 'plugin', 'native')
  assert(native.providerRequestCount > 0, 'no provider request was captured for native mode')
  assert(native.stopReason === 'completed', `unexpected native stopReason ${native.stopReason}`)
  for (const tool of NATIVE_TOOLS) {
    assert(native.toolNames.includes(tool), `tool ${tool} missing from native mode`)
  }
  assert(!native.toolNames.includes('run_code'), 'native mode must not expose run_code')

  const ptcMarker = `DSH_PTC_${randomUUID()}`
  const ptc = await probe(ptcMarker, 'plugin', 'ptc')
  assert(ptc.providerRequestCount > 0, 'no provider request was captured for ptc mode')
  assert(ptc.stopReason === 'completed', `unexpected ptc stopReason ${ptc.stopReason}`)
  assert(ptc.systemText.includes(ptcMarker), 'ptc deployment rules did not reach the provider')
  assert(
    ptc.toolNames.length === 1 && ptc.toolNames[0] === 'run_code',
    `ptc must expose only run_code, got ${ptc.toolNames.join(',')}`,
  )

  const legacyMarker = `DSH_LEGACY_${randomUUID()}`
  const legacy = await probe(legacyMarker, 'legacy-persona')
  assert(
    !legacy.systemText.includes(legacyMarker),
    'the legacy persona carrier unexpectedly delivered the rules; the negative control is not discriminating',
  )

  console.log(
    JSON.stringify({
      runtime: 'deepseekharness',
      spec,
      dshVersion,
      nodeVersion: node.version,
      systemPromptKeys: api.declaredKeys,
      toolCount: delivered.toolNames.length,
      rulesDelivered: true,
      legacyCarrierRejected: true,
      passed: true,
    }),
  )
} finally {
  await rm(temp, { recursive: true, force: true })
}
