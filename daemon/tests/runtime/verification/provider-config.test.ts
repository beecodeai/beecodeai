import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  providerIdentity,
  readRuntimeVerificationProviderConfig,
} from '../../../src/runtime/verification/provider-config'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function writeConfig(value: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'runtime-provider-config-'))
  tempDirs.push(dir)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'provider.json')
  writeFileSync(path, JSON.stringify(value))
  return path
}

describe('Runtime verification provider config', () => {
  it('loads the strict local provider contract', async () => {
    const config = await readRuntimeVerificationProviderConfig(
      writeConfig({
        label: 'acceptance-openai',
        model: 'gpt-5.2',
        modelApi: 'openai.responses',
        modelProviderId: 462068,
        env: { OPENAI_API_KEY: 'secret-value', OPENAI_BASE_URL: 'https://api.example.test' },
      }),
    )

    expect(config).toEqual({
      label: 'acceptance-openai',
      model: 'gpt-5.2',
      modelApi: 'openai.responses',
      modelProviderId: 462068,
      env: { OPENAI_API_KEY: 'secret-value', OPENAI_BASE_URL: 'https://api.example.test' },
    })
  })

  it('accepts localGatewayEnabled for exams that exercise the local gateway', async () => {
    const config = await readRuntimeVerificationProviderConfig(
      writeConfig({
        label: 'acceptance-gateway',
        model: 'deepseek-v4-flash',
        modelApi: 'anthropic.messages',
        localGatewayEnabled: true,
        env: { ANTHROPIC_API_KEY: 'secret', ANTHROPIC_BASE_URL: 'https://api.example.test' },
      }),
    )
    expect(config.localGatewayEnabled).toBe(true)
  })

  it('derives a report identity without provider env values', async () => {
    const config = await readRuntimeVerificationProviderConfig(
      writeConfig({
        label: 'builtin-login',
        model: null,
        env: { TOKEN_B: 'secret-b', TOKEN_A: 'secret-a' },
      }),
    )

    expect(providerIdentity(config)).toEqual({
      label: 'builtin-login',
      model: null,
      modelProviderId: null,
      providerKeyEnvNames: ['TOKEN_A', 'TOKEN_B'],
    })
    expect(JSON.stringify(providerIdentity(config))).not.toContain('secret-')
  })

  it('rejects fields outside the provider config contract', async () => {
    const path = writeConfig({
      label: 'acceptance-openai',
      model: 'gpt-5.2',
      env: {},
      apiKey: 'must-not-be-accepted',
    })

    await expect(readRuntimeVerificationProviderConfig(path)).rejects.toThrow(/apiKey/)
  })
})
