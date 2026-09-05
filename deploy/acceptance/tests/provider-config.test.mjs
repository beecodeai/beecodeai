import assert from 'node:assert/strict'
import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import test, { afterEach } from 'node:test'
import {
  generateRuntimeProviderConfigs,
  loadProviderConfig,
} from '../verifier/provider-config.mjs'
import { loadHumanCredentials } from '../verifier/human-credentials.mjs'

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
dskey=deepseek-secret
dsurl=https://deepseek.invalid/anthropic
dsmodel=deepseek-model
`)

  assert.deepEqual(await loadProviderConfig(envFile, 'codex'), {
    profile: 'openaiResponses',
    name: 'Runtime test codex provider',
    apiKey: 'response-secret',
    openaiUrl: 'https://response.invalid',
    modelId: 'response-model',
    modelApi: 'openai.responses',
    env: {
      OPENAI_API_KEY: 'response-secret',
      OPENAI_BASE_URL: 'https://response.invalid',
      OPENAI_MODEL: 'response-model',
    },
  })
  assert.deepEqual(await loadProviderConfig(envFile, 'claude'), {
    profile: 'anthropic',
    name: 'Runtime test claude provider',
    apiKey: 'deepseek-secret',
    anthropicUrl: 'https://deepseek.invalid/anthropic',
    openaiUrl: 'https://deepseek.invalid',
    modelId: 'deepseek-model',
    modelApi: 'anthropic.messages',
    env: {
      ANTHROPIC_AUTH_TOKEN: 'deepseek-secret',
      ANTHROPIC_BASE_URL: 'https://deepseek.invalid/anthropic',
      ANTHROPIC_MODEL: 'deepseek-model',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-model',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'deepseek-model',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-model',
    },
  })
  assert.deepEqual(await loadProviderConfig(envFile, 'deepseekharness'), {
    profile: 'anthropic',
    name: 'Runtime test deepseekharness provider',
    apiKey: 'anthropic-secret',
    anthropicUrl: 'https://anthropic.invalid',
    modelId: 'anthropic-model',
    modelApi: 'anthropic.messages',
    env: {
      ANTHROPIC_AUTH_TOKEN: 'anthropic-secret',
      ANTHROPIC_BASE_URL: 'https://anthropic.invalid',
      ANTHROPIC_MODEL: 'anthropic-model',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'anthropic-model',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'anthropic-model',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'anthropic-model',
    },
  })
  assert.equal((await loadProviderConfig(envFile, 'codebuddy')).modelApi, 'openai.chat')
  assert.deepEqual(await loadProviderConfig(envFile, 'goose'), {
    profile: 'openai',
    name: 'Runtime test goose provider',
    apiKey: 'openai-secret',
    openaiUrl: 'https://openai.invalid',
    modelId: 'openai-model',
    modelApi: 'openai.chat',
    env: {
      OPENAI_API_KEY: 'openai-secret',
      OPENAI_BASE_URL: 'https://openai.invalid',
      OPENAI_MODEL: 'openai-model',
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

test('loads explicit Human credentials from the private acceptance env file', async () => {
  await writeEnv(`
BEECODEAI_ACCEPTANCE_HUMAN_EMAIL=admin@example.test
BEECODEAI_ACCEPTANCE_HUMAN_PASSWORD=acceptance-password
`)
  assert.deepEqual(await loadHumanCredentials(envFile), {
    email: 'admin@example.test',
    password: 'acceptance-password',
  })

  await writeEnv('BEECODEAI_ACCEPTANCE_HUMAN_EMAIL=admin@example.test\n')
  await assert.rejects(loadHumanCredentials(envFile), /HUMAN_PASSWORD/)

  await writeEnv(
    'BEECODEAI_ACCEPTANCE_HUMAN_EMAIL=admin@example.test\nBEECODEAI_ACCEPTANCE_HUMAN_PASSWORD=password\n',
    0o644,
  )
  await assert.rejects(loadHumanCredentials(envFile), /permissions/)

  await writeEnv(
    'BEECODEAI_ACCEPTANCE_HUMAN_EMAIL=admin@example.test\nBEECODEAI_ACCEPTANCE_HUMAN_PASSWORD=password\nUNEXPECTED=value\n',
  )
  await assert.rejects(loadHumanCredentials(envFile), /Unknown Human acceptance env key/)
})

test('generates private L2 configs from the single acceptance env template', async () => {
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
dskey=deepseek-secret
dsurl=https://deepseek.invalid/anthropic
dsmodel=deepseek-model
`)
  const outputDir = resolve(root, 'generated')

  const paths = await generateRuntimeProviderConfigs({ envFile, outputDir })

  assert.deepEqual(Object.keys(paths), [
    'claude',
    'codex',
    'opencode',
    'codebuddy',
    'goose',
    'mimocode',
    'qwencode',
    'kimicode',
    'pi',
    'deepseekharness',
  ])
  assert.deepEqual(JSON.parse(await readFile(paths.codex, 'utf8')), {
    label: 'acceptance-codex',
    model: 'response-model',
    modelProviderId: 1,
    env: {
      OPENAI_API_KEY: 'response-secret',
      OPENAI_BASE_URL: 'https://response.invalid',
      OPENAI_MODEL: 'response-model',
    },
  })
  assert.deepEqual(JSON.parse(await readFile(paths.opencode, 'utf8')), {
    label: 'acceptance-opencode',
    model: 'openai-model',
    modelProviderId: 1,
    env: {
      OPENAI_API_KEY: 'openai-secret',
      OPENAI_BASE_URL: 'https://openai.invalid',
      OPENAI_MODEL: 'openai-model',
    },
  })
  assert.deepEqual(JSON.parse(await readFile(paths.codebuddy, 'utf8')), {
    label: 'acceptance-codebuddy',
    model: 'openai-model',
    env: {
      OPENAI_API_KEY: 'openai-secret',
      OPENAI_BASE_URL: 'https://openai.invalid',
      OPENAI_MODEL: 'openai-model',
    },
  })
  assert.deepEqual(JSON.parse(await readFile(paths.goose, 'utf8')), {
    label: 'acceptance-goose',
    model: 'openai-model',
    env: {
      OPENAI_API_KEY: 'openai-secret',
      OPENAI_BASE_URL: 'https://openai.invalid',
      OPENAI_MODEL: 'openai-model',
    },
  })
  assert.deepEqual(JSON.parse(await readFile(paths.mimocode, 'utf8')), {
    label: 'acceptance-mimocode',
    model: 'deepseek-model',
    modelProviderId: 1,
    env: {
      OPENAI_API_KEY: 'deepseek-secret',
      OPENAI_BASE_URL: 'https://deepseek.invalid',
      OPENAI_MODEL: 'deepseek-model',
    },
  })
  assert.equal(JSON.parse(await readFile(paths.pi, 'utf8')).modelProviderId, undefined)
  assert.deepEqual(JSON.parse(await readFile(paths.deepseekharness, 'utf8')), {
    label: 'acceptance-deepseekharness',
    model: 'anthropic-model',
    modelApi: 'anthropic.messages',
    env: {
      ANTHROPIC_AUTH_TOKEN: 'anthropic-secret',
      ANTHROPIC_BASE_URL: 'https://anthropic.invalid',
      ANTHROPIC_MODEL: 'anthropic-model',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'anthropic-model',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'anthropic-model',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'anthropic-model',
    },
  })
  assert.equal((await stat(outputDir)).mode & 0o077, 0)
  assert.equal((await stat(paths.mimocode)).mode & 0o077, 0)
})
