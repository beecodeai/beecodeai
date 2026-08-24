import assert from 'node:assert/strict'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import test, { afterEach } from 'node:test'
import { loadProviderConfig } from '../verifier/provider-config.mjs'

const root = resolve('tmp/provider-config')
const envFile = resolve(root, 'provider.env')

afterEach(() => rm(root, { recursive: true, force: true }))

async function writeEnv(contents, mode = 0o600) {
  await mkdir(root, { recursive: true })
  await writeFile(envFile, contents, { mode })
  await chmod(envFile, mode)
}

test('loads only the target Runtime provider profile without exposing unrelated values', async () => {
  await writeEnv(`
ACCEPTANCE_ANTHROPIC_API_KEY=anthropic-secret
ACCEPTANCE_ANTHROPIC_BASE_URL=https://anthropic.invalid
ACCEPTANCE_ANTHROPIC_MODEL=anthropic-model
ACCEPTANCE_OPENAI_API_KEY=openai-secret
ACCEPTANCE_OPENAI_BASE_URL=https://openai.invalid
ACCEPTANCE_OPENAI_MODEL=openai-model
ACCEPTANCE_OPENAI_RESPONSE_API_KEY=response-secret
ACCEPTANCE_OPENAI_RESPONSE_BASE_URL=https://response.invalid
ACCEPTANCE_OPENAI_RESPONSE_MODEL=response-model
`)

  assert.deepEqual(await loadProviderConfig(envFile, 'codex'), {
    profile: 'openaiResponses',
    name: 'Runtime test codex provider',
    env: {
      OPENAI_API_KEY: 'response-secret',
      OPENAI_BASE_URL: 'https://response.invalid',
      OPENAI_MODEL: 'response-model',
    },
  })
})

test('requires selected provider fields and private file permissions', async () => {
  await writeEnv('ACCEPTANCE_OPENAI_API_KEY=secret\n', 0o600)
  await assert.rejects(loadProviderConfig(envFile, 'opencode'), /Missing acceptance env key/)

  await writeEnv(
    'ACCEPTANCE_OPENAI_API_KEY=secret\nACCEPTANCE_OPENAI_BASE_URL=https://openai.invalid\nACCEPTANCE_OPENAI_MODEL=model\n',
    0o644,
  )
  await assert.rejects(loadProviderConfig(envFile, 'opencode'), /permissions/)
})
