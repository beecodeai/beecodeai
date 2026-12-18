/**
 * 本机引擎凭据读取（daemon 侧、只读文件、不执行引擎）。
 *
 * - 扫描只读配置，返回不含 Key 的 snapshot；
 * - 只有用户选中「已配置」并创建模型配置时，才通过 readEngineCredentialSecret 取一次 Key；
 * - Codex / Claude / CodeBuddy 的登录态可被 probeEngineLogin 真实探测。
 */
import { spawn } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse as parseToml } from 'smol-toml'
import { parse as parseYaml } from 'yaml'
import { createCodeBuddySdkLaunch, resolveCodeBuddyIdentity } from '../runtime/codebuddy/context'
import { readCodeBuddyLoginState } from '../runtime/codebuddy/login-state'
import {
  buildExternalProductSpawnInvocation,
  resolveExternalProductPath,
} from '../runtime/external-product'
import { parseModelWithContextWindow } from '../services/model-utils'
import { resolveAntigravityCliContext, runAntigravityCommand } from './antigravity/cli'
import { createAntigravityConnection } from './antigravity/client-connection'
import { terminateAntigravityProcess } from './antigravity/process-cleanup'
import type { ManagedRuntimeType } from './managed-runtime-manifest'
import { stripRuntimeProviderEnv } from './provider-env'

export type ModelApi =
  | 'anthropic.messages'
  | 'openai.chat'
  | 'openai.responses'
  | 'google.generative-ai'
export type EngineCredentialState = 'configured' | 'logged-in' | 'none'
export type EngineCredentialOrigin = 'config' | 'login' | 'none'

export interface EngineCredential {
  state: EngineCredentialState
  origin: EngineCredentialOrigin
  modelId: string | null
  modelApi: ModelApi | null
  baseUrl: string | null
  canFetchKey: boolean
}

export interface EngineCredentialSecret {
  apiKey: string
  baseUrl: string | null
  modelId: string
  modelApi: ModelApi
}

export type ProbeFailureCode =
  | 'AuthFailed'
  | 'LoginExpired'
  | 'Network'
  | 'ModelUnavailable'
  | 'Timeout'
  | 'Unknown'

export type ProbeResult =
  | { ok: true; latencyMs: number }
  | { ok: false; code: ProbeFailureCode; latencyMs: number }

const OFFICIAL_OPENAI = 'https://api.openai.com/v1'
const OFFICIAL_ANTHROPIC = 'https://api.anthropic.com'
const OFFICIAL_DSH = 'https://api.deepseek.com/anthropic'
const PROBE_TIMEOUT_MS = 18_000
const MAX_CAPTURE = 8_192

interface ReadResult {
  snapshot: EngineCredential
  apiKey: string | null
}

function none(): ReadResult {
  return {
    snapshot: {
      state: 'none',
      origin: 'none',
      modelId: null,
      modelApi: null,
      baseUrl: null,
      canFetchKey: false,
    },
    apiKey: null,
  }
}

function configured(
  apiKey: string,
  modelId: string,
  modelApi: ModelApi,
  baseUrl: string | null,
): ReadResult {
  return {
    snapshot: {
      state: 'configured',
      origin: 'config',
      modelId,
      modelApi,
      baseUrl,
      canFetchKey: true,
    },
    apiKey,
  }
}

function loggedIn(modelId: string, modelApi: ModelApi, baseUrl: string | null): ReadResult {
  return {
    snapshot: {
      state: 'logged-in',
      origin: 'login',
      modelId,
      modelApi,
      baseUrl,
      canFetchKey: false,
    },
    apiKey: null,
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/** 模型 ID 去掉 [1m] 这类上下文后缀，provider/agent 用 clean id。 */
function cleanModel(value: string | null): string | null {
  if (!value) return null
  return parseModelWithContextWindow(value)?.clean ?? value
}

async function readJson(path: string): Promise<Record<string, unknown> | null> {
  try {
    return asRecord(JSON.parse(await readFile(path, 'utf8')))
  } catch {
    return null
  }
}

async function readToml(path: string): Promise<Record<string, unknown> | null> {
  try {
    return asRecord(parseToml(await readFile(path, 'utf8')))
  } catch {
    return null
  }
}

async function readYaml(path: string): Promise<unknown> {
  try {
    return parseYaml(await readFile(path, 'utf8'))
  } catch {
    return null
  }
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}

/** 从 auth.json 这类对象里找 api key；type=oauth 的 token 不算。 */
function findApiKey(value: unknown): string | null {
  const rec = asRecord(value)
  if (!rec) return null
  const type = (asString(rec.type) ?? '').toLowerCase()
  const isApi = type === '' || type.includes('api') || type.includes('key')
  if (isApi) {
    for (const keyName of ['key', 'apiKey', 'api_key']) {
      const key = asString(rec[keyName])
      if (key) return key
    }
  }
  for (const child of Object.values(rec)) {
    const found = findApiKey(child)
    if (found) return found
  }
  return null
}

/** 按字段名递归找第一个非空字符串（model / baseURL 等）。 */
function findString(value: unknown, names: ReadonlySet<string>, depth = 0): string | null {
  if (depth > 6) return null
  // DSH 的 profile 补丁层是顶层数组，按数组继续往下找。
  if (Array.isArray(value)) {
    for (const child of value) {
      const found = findString(child, names, depth + 1)
      if (found) return found
    }
    return null
  }
  const rec = asRecord(value)
  if (!rec) return null
  for (const [key, child] of Object.entries(rec)) {
    if (names.has(key)) {
      const str = asString(child)
      if (str) return str
    }
  }
  for (const child of Object.values(rec)) {
    const found = findString(child, names, depth + 1)
    if (found) return found
  }
  return null
}

async function readCodex(home: string): Promise<ReadResult> {
  const auth = await readJson(join(home, '.codex', 'auth.json'))
  const config = await readToml(join(home, '.codex', 'config.toml'))
  const modelId = cleanModel(asString(config?.model))
  const providers = asRecord(config?.model_providers)
  const providerId = asString(config?.model_provider)
  const provider = providerId ? asRecord(providers?.[providerId]) : null
  const wireApi = (asString(provider?.wire_api) ?? 'responses').toLowerCase()
  // 产品只支持 Codex 的 Responses；chat 配置不标成可用，避免创建出跑不通的 Agent。
  if (wireApi !== 'responses') return none()
  const baseUrl = asString(provider?.base_url) ?? OFFICIAL_OPENAI
  const key = asString(auth?.OPENAI_API_KEY)
  if (key) {
    if (!modelId) return none()
    return configured(key, modelId, 'openai.responses', baseUrl)
  }
  const tokens = asRecord(auth?.tokens)
  if (tokens && (asString(tokens.access_token) || asString(tokens.refresh_token))) {
    return loggedIn(modelId ?? '', 'openai.responses', null)
  }
  return none()
}

function claudeEnv(settings: Record<string, unknown> | null): Record<string, unknown> {
  return asRecord(settings?.env) ?? {}
}

async function readClaude(home: string): Promise<ReadResult> {
  const settings = await readJson(join(home, '.claude', 'settings.json'))
  const env = claudeEnv(settings)
  const key = asString(env.ANTHROPIC_AUTH_TOKEN) ?? asString(env.ANTHROPIC_API_KEY)
  const baseUrl = asString(env.ANTHROPIC_BASE_URL) ?? OFFICIAL_ANTHROPIC
  const modelId = cleanModel(
    asString(env.ANTHROPIC_MODEL) ??
      asString(env.ANTHROPIC_DEFAULT_SONNET_MODEL) ??
      asString(env.ANTHROPIC_DEFAULT_OPUS_MODEL) ??
      asString(env.ANTHROPIC_DEFAULT_HAIKU_MODEL),
  )
  if (key) {
    if (!modelId) return none()
    return configured(key, modelId, 'anthropic.messages', baseUrl)
  }
  const credentials = await readJson(join(home, '.claude', '.credentials.json'))
  const oauth = asRecord(credentials?.claudeAiOauth)
  if (oauth && (asString(oauth.accessToken) || asString(oauth.refreshToken))) {
    return loggedIn(modelId ?? '', 'anthropic.messages', null)
  }
  return none()
}

const BASE_URL_KEYS = new Set(['baseURL', 'baseUrl', 'base_url'])

/** DSH 桌面版的端点写在 profile 的加载层里；用户改了中转地址时以它为准。 */
async function dshProfileBaseUrl(home: string): Promise<string | null> {
  const root = join(home, '.dsh', 'profiles')
  let entries: string[]
  try {
    entries = (await readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
  } catch {
    return null
  }
  // desktop 是用户自己装的桌面版；其它 profile 是 SDK / 服务端形态，排在后面。
  const names = entries.sort((a, b) =>
    a === 'desktop' ? -1 : b === 'desktop' ? 1 : a.localeCompare(b),
  )
  for (const name of names) {
    for (const file of ['cordis.patch.yml', 'cordis.yml']) {
      const found = findString(await readYaml(join(root, name, file)), BASE_URL_KEYS)
      if (found) return found
    }
  }
  return null
}

async function readDeepSeekHarness(home: string): Promise<ReadResult> {
  const credentials = asRecord(await readYaml(join(home, '.dsh', '.credentials.yaml')))
  const refs = asRecord(credentials?.refs)
  const key = asString(refs?.DEEPSEEK_API_KEY) ?? asString(credentials?.DEEPSEEK_API_KEY)
  if (!key) return none()
  const baseUrl =
    (await dshProfileBaseUrl(home)) ?? findString(credentials, BASE_URL_KEYS) ?? OFFICIAL_DSH
  return configured(key, 'deepseek-flash', 'anthropic.messages', baseUrl)
}

async function readPi(home: string): Promise<ReadResult> {
  const auth = await readJson(join(home, '.pi', 'agent', 'auth.json'))
  const key = findApiKey(auth)
  if (!key) return none()
  const settings = await readJson(join(home, '.pi', 'agent', 'settings.json'))
  const store = await readJson(join(home, '.pi', 'agent', 'models-store.json'))
  const modelId = cleanModel(
    asString(settings?.model) ??
      findString(settings, new Set(['model', 'modelId'])) ??
      findString(store, new Set(['model', 'modelId'])),
  )
  const baseUrl =
    findString(auth, new Set(['baseURL', 'baseUrl', 'base_url'])) ??
    findString(settings, new Set(['baseURL', 'baseUrl', 'base_url']))
  if (!modelId || !baseUrl) return none()
  const modelApi: ModelApi = baseUrl.includes('anthropic') ? 'anthropic.messages' : 'openai.chat'
  return configured(key, modelId, modelApi, baseUrl)
}

async function readOpenCodeFamily(
  home: string,
  type: 'opencode' | 'mimocode',
): Promise<ReadResult> {
  const candidates =
    type === 'opencode'
      ? [
          join(home, '.local', 'share', 'opencode', 'auth.json'),
          join(home, 'Library', 'Application Support', 'opencode', 'auth.json'),
          join(home, 'AppData', 'Roaming', 'opencode', 'auth.json'),
        ]
      : [
          join(home, '.local', 'share', 'mimocode', 'auth.json'),
          join(home, '.config', 'mimocode', 'auth.json'),
        ]
  let auth: Record<string, unknown> | null = null
  for (const path of candidates) {
    auth = await readJson(path)
    if (auth) break
  }
  const key = findApiKey(auth)
  if (!key) return none()
  const configCandidates =
    type === 'opencode'
      ? [join(home, '.config', 'opencode', 'opencode.json'), join(home, 'opencode.json')]
      : [join(home, '.config', 'mimocode', 'config.json')]
  let config: Record<string, unknown> | null = null
  for (const path of configCandidates) {
    config = await readJson(path)
    if (config) break
  }
  const modelId = findString(config, new Set(['model', 'modelId']))
  const baseUrl = findString(config, new Set(['baseURL', 'baseUrl', 'base_url']))
  if (!modelId || !baseUrl) return none()
  const modelApi: ModelApi = baseUrl.includes('anthropic') ? 'anthropic.messages' : 'openai.chat'
  return configured(key, modelId, modelApi, baseUrl)
}

async function readKimi(home: string): Promise<ReadResult> {
  const config = await readToml(join(home, '.kimi-code', 'config.toml'))
  const key = findString(config, new Set(['api_key', 'apiKey', 'key']))
  const modelId = findString(config, new Set(['model', 'modelId']))
  const baseUrl = findString(config, new Set(['base_url', 'baseUrl', 'baseURL']))
  if (!key || !modelId || !baseUrl) return none()
  const modelApi: ModelApi = baseUrl.includes('anthropic') ? 'anthropic.messages' : 'openai.chat'
  return configured(key, modelId, modelApi, baseUrl)
}

async function readGoose(home: string): Promise<ReadResult> {
  const config = asRecord(await readYaml(join(home, '.config', 'goose', 'config.yaml')))
  const modelId = asString(config?.GOOSE_MODEL) ?? findString(config, new Set(['model']))
  const anthropicKey = asString(config?.ANTHROPIC_API_KEY)
  const openaiKey = asString(config?.OPENAI_API_KEY)
  const key = anthropicKey ?? openaiKey
  const baseUrl = findString(config, new Set(['base_url', 'baseURL', 'baseUrl']))
  if (!key || !modelId || !baseUrl) return none()
  const modelApi: ModelApi = anthropicKey ? 'anthropic.messages' : 'openai.chat'
  return configured(key, modelId, modelApi, baseUrl)
}

async function readQwen(home: string): Promise<ReadResult> {
  const settings = await readJson(join(home, '.qwen', 'settings.json'))
  const envText = await readText(join(home, '.qwen', '.env'))
  const envKey = envText
    ? /^(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|QWEN_API_KEY)=(.+)$/m.exec(envText)?.[1]?.trim()
    : null
  const key =
    findString(settings, new Set(['apiKey', 'api_key', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY'])) ??
    envKey ??
    null
  const modelId =
    findString(settings, new Set(['model', 'modelId', 'OPENAI_MODEL'])) ||
    envText?.match(/^(?:OPENAI_MODEL|QWEN_MODEL)=(.+)$/m)?.[1]?.trim()
  const baseUrl =
    findString(settings, new Set(['baseURL', 'baseUrl', 'base_url'])) ||
    envText?.match(/^(?:OPENAI_BASE_URL|QWEN_BASE_URL)=(.+)$/m)?.[1]?.trim()
  if (!key || !modelId || !baseUrl) return none()
  const modelApi: ModelApi = baseUrl.includes('anthropic') ? 'anthropic.messages' : 'openai.chat'
  return configured(key, modelId, modelApi, baseUrl)
}

async function readRaw(type: ManagedRuntimeType, home: string): Promise<ReadResult> {
  switch (type) {
    case 'codex':
      return readCodex(home)
    case 'claude':
      return readClaude(home)
    case 'deepseekharness':
      return readDeepSeekHarness(home)
    case 'pi':
      return readPi(home)
    case 'opencode':
      return readOpenCodeFamily(home, 'opencode')
    case 'mimocode':
      return readOpenCodeFamily(home, 'mimocode')
    case 'kimicode':
      return readKimi(home)
    case 'goose':
      return readGoose(home)
    case 'qwencode':
      return readQwen(home)
    case 'codebuddy':
      // CodeBuddy 的本地会话是 gzip+base64 二进制，IDE 与 CLI 两套；本轮只自配 Key。
      return none()
    default:
      return none()
  }
}

export async function readEngineCredential(
  type: ManagedRuntimeType,
  opts: { homeDir?: string } = {},
): Promise<EngineCredential> {
  return (await readRaw(type, opts.homeDir ?? homedir())).snapshot
}

export async function readEngineCredentialSecret(
  type: ManagedRuntimeType,
  opts: { homeDir?: string } = {},
): Promise<EngineCredentialSecret | null> {
  const result = await readRaw(type, opts.homeDir ?? homedir())
  const { snapshot } = result
  if (
    snapshot.state !== 'configured' ||
    !result.apiKey ||
    !snapshot.modelId ||
    !snapshot.modelApi
  ) {
    return null
  }
  return {
    apiKey: result.apiKey,
    baseUrl: snapshot.baseUrl,
    modelId: snapshot.modelId,
    modelApi: snapshot.modelApi,
  }
}

function classifyProbeFailure(output: string): ProbeFailureCode {
  const text = output.toLowerCase()
  if (/login|log in|sign in|unauthor|401|403|invalid.*(key|token)|expired/.test(text)) {
    return /expired|login|log in|sign in/.test(text) ? 'LoginExpired' : 'AuthFailed'
  }
  if (/network|econn|enotfound|fetch failed|socket|dns/.test(text)) return 'Network'
  if (/model|not found|unsupported/.test(text)) return 'ModelUnavailable'
  return 'Unknown'
}

async function runProbe(
  command: string,
  args: string[],
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<ProbeResult> {
  const started = Date.now()
  // 继承环境里的 provider 变量会让「只有 OAuth」的引擎拿别人的 Key 假通过；
  // ELECTRON_RUN_AS_NODE 会让 Electron 客户端被当成 Node 脚本静默退出。
  const env = stripRuntimeProviderEnv(process.env as Record<string, string>)
  delete env.ELECTRON_RUN_AS_NODE
  // 与安装校验、Agent 运行同一条入口：Android 的 daemon 在 ART 进程里，兼容层只有登录 shell
  // 能触发；用绝对路径而不是裸命令名（daemon 的 PATH 里没有 ~/.local/bin）。
  // 发现用探测自己的环境（已去掉 provider 变量），和下面真正启动引擎的那份保持一致。
  // 发现必须放在建临时目录之前：没装这个引擎时这里直接返回，不能留下没人清理的空目录。
  const executable = await resolveExternalProductPath(command, { resolvedEnv: env })
  if (!executable) return { ok: false, code: 'Unknown', latencyMs: Date.now() - started }
  const invocation = buildExternalProductSpawnInvocation(process.platform, executable, args, env)
  const cwd = await mkdtemp(join(tmpdir(), 'beecodeai-probe-'))
  let timedOut = false
  let stdout = ''
  let stderr = ''
  try {
    const child = spawn(invocation.executable, invocation.args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = (stdout + chunk.toString()).slice(-MAX_CAPTURE)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-MAX_CAPTURE)
    })
    const exitCode = await new Promise<number | null>((resolve) => {
      child.on('error', () => resolve(null))
      child.on('close', (code) => resolve(code))
    })
    clearTimeout(timer)
    const latencyMs = Date.now() - started
    if (timedOut) return { ok: false, code: 'Timeout', latencyMs }
    if (exitCode === 0) return { ok: true, latencyMs }
    // 126/127 = 兼容层/登录 shell 说「这个程序起不来」，不是引擎回的业务错误。
    if (process.platform === 'android' && (exitCode === 126 || exitCode === 127)) {
      return { ok: false, code: 'Unknown', latencyMs }
    }
    return { ok: false, code: classifyProbeFailure(`${stdout}\n${stderr}`), latencyMs }
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {
      // best-effort cleanup; probe 结果不因临时目录清理失败而变
    })
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('probe timeout')), timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

function classifyCodeBuddyProbeFailure(message: string): ProbeFailureCode {
  const text = message.toLowerCase()
  if (/login|log in|sign in|unauthor|401|403|invalid.*(key|token)|expired|authenticat/.test(text)) {
    return 'LoginExpired'
  }
  if (/network|econn|enotfound|fetch failed|socket|dns/.test(text)) return 'Network'
  if (/model|not found|unsupported/.test(text)) return 'ModelUnavailable'
  return 'Unknown'
}

/**
 * CodeBuddy 登录探测：先看会话文件，再起临时 SDK 会话确认 CLI 能跑。
 *
 * **不能用 `getAvailableModels` 判断登录**：实测（本机登出状态）它仍返回一份静态模型
 * 列表、SDK 会话也能连上，用它当登录判据会把「未登录」误报成成功。
 * 登录事实只来自 CLI 自己的会话文件（与首跑行、Agent 表单同一判据）。
 * 不发送对话请求，不消耗 token。
 */
async function probeCodeBuddyLogin(timeoutMs: number): Promise<ProbeResult> {
  const started = Date.now()
  const latency = () => Date.now() - started
  let cwd: string | undefined
  try {
    const identity = await resolveCodeBuddyIdentity()
    if (!identity) return { ok: false, code: 'AuthFailed', latencyMs: latency() }
    const login = await readCodeBuddyLoginState({ env: identity.environment })
    if (login.state !== 'logged-in')
      return { ok: false, code: 'LoginExpired', latencyMs: latency() }
    cwd = await mkdtemp(join(tmpdir(), 'beecodeai-probe-'))
    const launch = createCodeBuddySdkLaunch(identity)
    const { unstable_v2_createSession } = await import('@tencent-ai/agent-sdk')
    const session = unstable_v2_createSession({
      cwd,
      pathToCodebuddyCode: launch.path,
      ...(launch.executable ? { executable: launch.executable } : {}),
      permissionMode: 'bypassPermissions',
      env: identity.environment,
      settingSources: ['project'],
    })
    try {
      // 只验证 CLI 起得来；登录是否有效已由会话文件回答。
      await withTimeout(session.connect(), timeoutMs)
      return { ok: true, latencyMs: latency() }
    } finally {
      try {
        session.close()
      } catch {
        // best-effort
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      code: /timeout/i.test(message) ? 'Timeout' : classifyCodeBuddyProbeFailure(message),
      latencyMs: latency(),
    }
  } finally {
    if (cwd) {
      await rm(cwd, { recursive: true, force: true }).catch(() => {
        // best-effort cleanup; probe 结果不因临时目录清理失败而变
      })
    }
  }
}

/**
 * Antigravity 登录探测：先用官方 `agy login --status` 确认 Google 账号登录态，
 * 再启动一次 ACP 握手确认 CLI 能跑；不发送对话请求、不消耗 token。
 */
async function probeAntigravityLogin(timeoutMs: number): Promise<ProbeResult> {
  const started = Date.now()
  const latency = () => Date.now() - started
  let cwd: string | undefined
  try {
    const context = await resolveAntigravityCliContext()
    if (!context) return { ok: false, code: 'AuthFailed', latencyMs: latency() }
    const status = await runAntigravityCommand(
      context.executable,
      ['login', '--status'],
      context.env,
      Math.min(5_000, timeoutMs),
    )
    if (status.timedOut) return { ok: false, code: 'Timeout', latencyMs: latency() }
    if (status.exitCode !== 0) return { ok: false, code: 'LoginExpired', latencyMs: latency() }
    cwd = await mkdtemp(join(tmpdir(), 'beecodeai-probe-'))
    const connection = await createAntigravityConnection({
      authMethod: 'oauth-personal',
      executable: context.executable,
      env: context.env,
      workdir: cwd,
    })
    try {
      return { ok: true, latencyMs: latency() }
    } finally {
      await terminateAntigravityProcess(connection.proc).catch(() => undefined)
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      code: /timeout/i.test(message) ? 'Timeout' : classifyProbeFailure(message),
      latencyMs: latency(),
    }
  } finally {
    if (cwd) {
      await rm(cwd, { recursive: true, force: true }).catch(() => {
        // best-effort cleanup; probe 结果不因临时目录清理失败而变
      })
    }
  }
}

export async function probeEngineLogin(
  type: 'codex' | 'claude' | 'codebuddy' | 'antigravity',
  opts: { timeoutMs?: number } = {},
): Promise<ProbeResult> {
  const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS
  if (type === 'codebuddy') return probeCodeBuddyLogin(timeoutMs)
  if (type === 'antigravity') return probeAntigravityLogin(timeoutMs)
  if (type === 'codex') {
    return runProbe(
      'codex',
      ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '--color', 'never', '只回复 OK'],
      timeoutMs,
    )
  }
  return runProbe('claude', ['-p', '只回复 OK', '--output-format', 'text'], timeoutMs)
}
