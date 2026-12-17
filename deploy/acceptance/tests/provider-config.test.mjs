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
dsurl_anthropic=https://deepseek.invalid/anthropic
dsmodel=deepseek-model
gemini_apikey=gemini-secret
`)

  assert.deepEqual(await loadProviderConfig(envFile, 'codex'), {
    profile: 'deepseekResponses',
    name: 'Runtime test codex provider',
    apiKey: 'deepseek-secret',
    openaiUrl: 'https://deepseek.invalid',
    modelId: 'deepseek-model',
    modelApi: 'openai.responses',
    env: {
      OPENAI_API_KEY: 'deepseek-secret',
      OPENAI_BASE_URL: 'https://deepseek.invalid',
      OPENAI_MODEL: 'deepseek-model',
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
  assert.deepEqual(await loadProviderConfig(envFile, 'kimicode'), {
    profile: 'anthropic',
    name: 'Runtime test kimicode provider',
    apiKey: 'deepseek-secret',
    anthropicUrl: 'https://deepseek.invalid/anthropic',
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
    profile: 'deepseek',
    name: 'Runtime test deepseekharness provider',
    apiKey: 'deepseek-secret',
    openaiUrl: 'https://deepseek.invalid',
    modelId: 'deepseek-model',
    modelApi: 'openai.chat',
    env: {
      OPENAI_API_KEY: 'deepseek-secret',
      OPENAI_BASE_URL: 'https://deepseek.invalid',
      OPENAI_MODEL: 'deepseek-model',
    },
  })
  assert.equal((await loadProviderConfig(envFile, 'codebuddy')).modelApi, 'openai.chat')
  assert.deepEqual(await loadProviderConfig(envFile, 'opencode'), {
    profile: 'deepseek',
    name: 'Runtime test opencode provider',
    apiKey: 'deepseek-secret',
    openaiUrl: 'https://deepseek.invalid',
    modelId: 'deepseek-model',
    modelApi: 'openai.chat',
    env: {
      OPENAI_API_KEY: 'deepseek-secret',
      OPENAI_BASE_URL: 'https://deepseek.invalid',
      OPENAI_MODEL: 'deepseek-model',
    },
  })
  assert.deepEqual(await loadProviderConfig(envFile, 'qwencode'), {
    profile: 'anthropic',
    name: 'Runtime test qwencode provider',
    apiKey: 'deepseek-secret',
    anthropicUrl: 'https://deepseek.invalid/anthropic',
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
  assert.deepEqual(await loadProviderConfig(envFile, 'antigravity'), {
    profile: 'gemini',
    name: 'Runtime test antigravity provider',
    apiKey: 'gemini-secret',
    geminiUrl: 'https://generativelanguage.googleapis.com',
    modelId: 'gemini-3.8-flash',
    modelApi: 'google.generative-ai',
    env: {
      GEMINI_API_KEY: 'gemini-secret',
      GOOGLE_GEMINI_BASE_URL: 'https://generativelanguage.googleapis.com',
      GEMINI_MODEL: 'gemini-3.8-flash',
    },
  })
})

test('requires selected provider fields and private file permissions', async () => {
  await writeEnv('ACCEPTANCE_OPENAI_API_KEY=secret\n', 0o600)
  await assert.rejects(loadProviderConfig(envFile, 'goose'), /Missing acceptance env key/)

  await writeEnv(
    'ACCEPTANCE_OPENAI_API_KEY=secret\nACCEPTANCE_OPENAI_BASE_URL=https://openai.invalid\nACCEPTANCE_OPENAI_MODEL=model\n',
    0o644,
  )
  await assert.rejects(loadProviderConfig(envFile, 'goose'), /permissions/)
})

test('ignores unrelated keys carried by a shared credential env file', async () => {
  await writeEnv(`
ACCEPTANCE_OPENAI_API_KEY=secret
ACCEPTANCE_OPENAI_BASE_URL=https://openai.invalid
ACCEPTANCE_OPENAI_MODEL=model
bailian_apikey=unrelated-secret
bailian_empty=
`)

  const provider = await loadProviderConfig(envFile, 'goose')
  assert.equal(provider.apiKey, 'secret')
  assert.equal(provider.modelId, 'model')
})

test('loads explicit Human credentials from the private acceptance env file', async () => {
  await writeEnv(`
BEECODEAI_ACCEPTANCE_HUMAN_ACCOUNT=admin@example.test
BEECODEAI_ACCEPTANCE_HUMAN_PASSWORD=acceptance-password
`)
  assert.deepEqual(await loadHumanCredentials(envFile), {
    account: 'admin@example.test',
    password: 'acceptance-password',
  })

  await writeEnv('BEECODEAI_ACCEPTANCE_HUMAN_ACCOUNT=admin@example.test\n')
  await assert.rejects(loadHumanCredentials(envFile), /HUMAN_PASSWORD/)

  await writeEnv(
    'BEECODEAI_ACCEPTANCE_HUMAN_ACCOUNT=admin@example.test\nBEECODEAI_ACCEPTANCE_HUMAN_PASSWORD=password\n',
    0o644,
  )
  await assert.rejects(loadHumanCredentials(envFile), /permissions/)

  await writeEnv(
    'BEECODEAI_ACCEPTANCE_HUMAN_ACCOUNT=admin@example.test\nBEECODEAI_ACCEPTANCE_HUMAN_PASSWORD=password\nUNEXPECTED=value\n',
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
dsurl_anthropic=https://deepseek.invalid/anthropic
dsmodel=deepseek-model
gemini_apikey=gemini-secret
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
    'antigravity',
  ])
  assert.deepEqual(JSON.parse(await readFile(paths.codex, 'utf8')), {
    label: 'acceptance-codex',
    model: 'deepseek-model',
    modelProviderId: 1,
    env: {
      OPENAI_API_KEY: 'deepseek-secret',
      OPENAI_BASE_URL: 'https://deepseek.invalid',
      OPENAI_MODEL: 'deepseek-model',
    },
  })
  assert.deepEqual(JSON.parse(await readFile(paths.opencode, 'utf8')), {
    label: 'acceptance-opencode',
    model: 'deepseek-model',
    modelProviderId: 1,
    env: {
      OPENAI_API_KEY: 'deepseek-secret',
      OPENAI_BASE_URL: 'https://deepseek.invalid',
      OPENAI_MODEL: 'deepseek-model',
    },
  })
  assert.deepEqual(JSON.parse(await readFile(paths.codebuddy, 'utf8')), {
    label: 'acceptance-codebuddy',
    model: 'deepseek-model',
    env: {
      OPENAI_API_KEY: 'deepseek-secret',
      OPENAI_BASE_URL: 'https://deepseek.invalid',
      OPENAI_MODEL: 'deepseek-model',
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
  assert.deepEqual(JSON.parse(await readFile(paths.qwencode, 'utf8')), {
    label: 'acceptance-qwencode',
    model: 'deepseek-model',
    env: {
      ANTHROPIC_AUTH_TOKEN: 'deepseek-secret',
      ANTHROPIC_BASE_URL: 'https://deepseek.invalid/anthropic',
      ANTHROPIC_MODEL: 'deepseek-model',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-model',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'deepseek-model',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-model',
    },
  })
  assert.deepEqual(JSON.parse(await readFile(paths.kimicode, 'utf8')), {
    label: 'acceptance-kimicode',
    model: 'deepseek-model',
    env: {
      ANTHROPIC_AUTH_TOKEN: 'deepseek-secret',
      ANTHROPIC_BASE_URL: 'https://deepseek.invalid/anthropic',
      ANTHROPIC_MODEL: 'deepseek-model',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-model',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'deepseek-model',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-model',
    },
  })
  assert.equal(JSON.parse(await readFile(paths.pi, 'utf8')).modelProviderId, undefined)
  assert.deepEqual(JSON.parse(await readFile(paths.deepseekharness, 'utf8')), {
    label: 'acceptance-deepseekharness',
    model: 'deepseek-model',
    modelApi: 'openai.chat',
    env: {
      OPENAI_API_KEY: 'deepseek-secret',
      OPENAI_BASE_URL: 'https://deepseek.invalid',
      OPENAI_MODEL: 'deepseek-model',
    },
  })
  assert.deepEqual(JSON.parse(await readFile(paths.antigravity, 'utf8')), {
    label: 'acceptance-antigravity',
    model: 'gemini-3.8-flash',
    modelApi: 'google.generative-ai',
    env: {
      GEMINI_API_KEY: 'gemini-secret',
      GOOGLE_GEMINI_BASE_URL: 'https://generativelanguage.googleapis.com',
      GEMINI_MODEL: 'gemini-3.8-flash',
    },
  })
  assert.equal((await stat(outputDir)).mode & 0o077, 0)
  assert.equal((await stat(paths.mimocode)).mode & 0o077, 0)
})

test('accepts the explicit DeepSeek Anthropic/OpenAI URL template', async () => {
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
dsmodel=deepseek-model
dsurl_anthropic=https://deepseek.invalid/anthropic
dsurl_openai=https://deepseek.invalid/v1
`)

  const claude = await loadProviderConfig(envFile, 'claude')
  assert.equal(claude.apiKey, 'deepseek-secret')
  assert.equal(claude.anthropicUrl, 'https://deepseek.invalid/anthropic')
  assert.equal(claude.openaiUrl, 'https://deepseek.invalid/v1')
  assert.equal(claude.env.ANTHROPIC_BASE_URL, 'https://deepseek.invalid/anthropic')

  for (const runtimeType of ['deepseekharness', 'mimocode']) {
    const provider = await loadProviderConfig(envFile, runtimeType)
    assert.equal(provider.profile, 'deepseek')
    assert.equal(provider.openaiUrl, 'https://deepseek.invalid/v1')
    assert.equal(provider.env.OPENAI_BASE_URL, 'https://deepseek.invalid/v1')
  }
})

test('derives the DeepSeek OpenAI URL when only dsurl_anthropic is present', async () => {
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
dsmodel=deepseek-model
dsurl_anthropic=https://deepseek.invalid/anthropic
`)

  assert.equal(
    (await loadProviderConfig(envFile, 'deepseekharness')).openaiUrl,
    'https://deepseek.invalid',
  )
})
