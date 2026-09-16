import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { assertRuntimeType, runtimeProviderProfiles } from './runtime-catalog.mjs'

const acceptanceModelProviderId = 1
const runtimesRequiringModelProviderId = new Set(['codex', 'opencode', 'mimocode'])

const profileFields = Object.freeze({
  anthropic: {
    source: [
      'ACCEPTANCE_ANTHROPIC_API_KEY',
      'ACCEPTANCE_ANTHROPIC_BASE_URL',
      'ACCEPTANCE_ANTHROPIC_MODEL',
    ],
    modelKey: 'ANTHROPIC_MODEL',
    build(values) {
      const model = values.ACCEPTANCE_ANTHROPIC_MODEL
      return {
        ANTHROPIC_AUTH_TOKEN: values.ACCEPTANCE_ANTHROPIC_API_KEY,
        ANTHROPIC_BASE_URL: values.ACCEPTANCE_ANTHROPIC_BASE_URL,
        ANTHROPIC_MODEL: model,
        ANTHROPIC_DEFAULT_SONNET_MODEL: model,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: model.replace('pro', 'flash'),
        ANTHROPIC_DEFAULT_OPUS_MODEL: model,
      }
    },
  },
  openai: {
    source: [
      'ACCEPTANCE_OPENAI_API_KEY',
      'ACCEPTANCE_OPENAI_BASE_URL',
      'ACCEPTANCE_OPENAI_MODEL',
    ],
    modelKey: 'OPENAI_MODEL',
    build: (values) => ({
      OPENAI_API_KEY: values.ACCEPTANCE_OPENAI_API_KEY,
      OPENAI_BASE_URL: values.ACCEPTANCE_OPENAI_BASE_URL,
      OPENAI_MODEL: values.ACCEPTANCE_OPENAI_MODEL,
    }),
  },
  openaiResponses: {
    source: [
      'ACCEPTANCE_OPENAI_RESPONSE_API_KEY',
      'ACCEPTANCE_OPENAI_RESPONSE_BASE_URL',
      'ACCEPTANCE_OPENAI_RESPONSE_MODEL',
    ],
    modelKey: 'OPENAI_MODEL',
    build: (values) => ({
      OPENAI_API_KEY: values.ACCEPTANCE_OPENAI_RESPONSE_API_KEY,
      OPENAI_BASE_URL: values.ACCEPTANCE_OPENAI_RESPONSE_BASE_URL,
      OPENAI_MODEL: values.ACCEPTANCE_OPENAI_RESPONSE_MODEL,
    }),
  },
  deepseek: {
    source: ['dskey', 'dsurl', 'dsmodel'],
    modelKey: 'OPENAI_MODEL',
    build: (values) => ({
      OPENAI_API_KEY: values.dskey,
      OPENAI_BASE_URL: deepseekOpenAiUrl(values),
      OPENAI_MODEL: values.dsmodel,
    }),
  },
})

const claudeFields = Object.freeze({
  source: ['dskey', 'dsurl', 'dsmodel'],
  modelKey: 'ANTHROPIC_MODEL',
  build: (values) => ({
    ANTHROPIC_AUTH_TOKEN: values.dskey,
    ANTHROPIC_BASE_URL: deepseekAnthropicUrl(values),
    ANTHROPIC_MODEL: values.dsmodel,
    ANTHROPIC_DEFAULT_SONNET_MODEL: values.dsmodel,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: values.dsmodel,
    ANTHROPIC_DEFAULT_OPUS_MODEL: values.dsmodel,
  }),
})

const knownFields = new Set([
  ...Object.values(profileFields).flatMap(({ source }) => source),
  ...claudeFields.source,
  // DeepSeek Provider 的显式协议 Base URL；旧模板只有 dsurl（Anthropic 形态）。
  'dsurl_anthropic',
  'dsurl_openai',
])

function parseEnv(contents) {
  const values = Object.create(null)
  for (const line of contents.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const separator = trimmed.indexOf('=')
    if (separator < 1) throw new Error('Invalid acceptance env line')
    const name = trimmed.slice(0, separator).trim()
    const value = trimmed.slice(separator + 1).trim()
    if (!knownFields.has(name)) throw new Error(`Unknown acceptance env key: ${name}`)
    if (Object.hasOwn(values, name)) throw new Error(`Duplicate acceptance env key: ${name}`)
    if (!value) throw new Error(`Acceptance env key is empty: ${name}`)
    values[name] = value
  }
  // 兼容：新模板用 dsurl_anthropic 表达 dsurl 的同一值，旧代码路径仍按 dsurl 取。
  if (!values.dsurl && (values.dsurl_anthropic || values.dsurl_openai)) {
    values.dsurl = values.dsurl_anthropic ?? values.dsurl_openai
  }
  return values
}

function openAiBaseUrl(anthropicUrl) {
  return anthropicUrl.replace(/\/+$/u, '').replace(/\/anthropic$/u, '')
}

/** DeepSeek Provider 的 Anthropic 形态 Base URL。 */
function deepseekAnthropicUrl(values) {
  return values.dsurl_anthropic ?? values.dsurl
}

/** DeepSeek Provider 的 OpenAI 形态 Base URL：优先用模板显式值，否则从 Anthropic 形态推导。 */
function deepseekOpenAiUrl(values) {
  return values.dsurl_openai ?? openAiBaseUrl(values.dsurl)
}

export async function loadAcceptanceEnvValues(path) {
  const file = await stat(path)
  if ((file.mode & 0o077) !== 0) {
    throw new Error('Acceptance env file permissions must be 0600 or stricter')
  }
  return parseEnv(await readFile(path, 'utf8'))
}

function buildProviderConfig(values, runtimeType) {
  assertRuntimeType(runtimeType)
  const profile = runtimeProviderProfiles[runtimeType]
  const definition = runtimeType === 'claude' ? claudeFields : profileFields[profile]
  for (const name of definition.source) {
    if (!Object.hasOwn(values, name)) throw new Error(`Missing acceptance env key: ${name}`)
  }
  return {
    profile,
    name: `Runtime test ${runtimeType} provider`,
    apiKey: values[definition.source[0]],
    ...(runtimeType === 'claude'
      ? {
          anthropicUrl: deepseekAnthropicUrl(values),
          openaiUrl: deepseekOpenAiUrl(values),
        }
      : profile === 'anthropic'
        ? { anthropicUrl: values[definition.source[1]] }
      : profile === 'openai' || profile === 'openaiResponses'
        ? { openaiUrl: values[profile === 'openai' ? 'ACCEPTANCE_OPENAI_BASE_URL' : 'ACCEPTANCE_OPENAI_RESPONSE_BASE_URL'] }
        : profile === 'deepseek'
          ? { openaiUrl: deepseekOpenAiUrl(values) }
        : {}),
    modelId: values[definition.source[2]],
    modelApi:
      profile === 'anthropic'
        ? 'anthropic.messages'
        : profile === 'openaiResponses'
          ? 'openai.responses'
          : 'openai.chat',
    env: definition.build(values),
  }
}

export async function loadProviderConfig(path, runtimeType) {
  return buildProviderConfig(await loadAcceptanceEnvValues(path), runtimeType)
}

export async function generateRuntimeProviderConfigs({ envFile, outputDir }) {
  const values = await loadAcceptanceEnvValues(envFile)
  await mkdir(outputDir, { recursive: true, mode: 0o700 })
  await chmod(outputDir, 0o700)
  const paths = Object.create(null)

  for (const runtimeType of Object.keys(runtimeProviderProfiles)) {
    const provider = buildProviderConfig(values, runtimeType)
    const definition = profileFields[provider.profile]
    const path = resolve(outputDir, `${runtimeType}.json`)
    const config = {
      label: `acceptance-${runtimeType}`,
      model: provider.env[definition.modelKey],
      ...(runtimeType === 'deepseekharness' ? { modelApi: provider.modelApi } : {}),
      ...(runtimesRequiringModelProviderId.has(runtimeType)
        ? { modelProviderId: acceptanceModelProviderId }
        : {}),
      env: provider.env,
    }
    await writeFile(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
    await chmod(path, 0o600)
    paths[runtimeType] = path
  }
  return paths
}
