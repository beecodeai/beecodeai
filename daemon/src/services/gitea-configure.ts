import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { buildId as embeddedBuildId } from '../build-metadata'
import { getBeecodeaiDir } from '../env-config'
import { RpcError } from '../rpc'
import { getLoginEnvironment, productBinDir } from './login-shell'
import { resolveRealBin } from './real-bin'
import {
  BEECODEAI_TEA_LOGIN_PREFIX,
  teaConfigPathForEnvironment,
  teaLoginName,
} from './tea-config-path'

/**
 * 设备 Gitea 身份的 daemon 侧实现。
 *
 * 对外的 configure / status / clear 都返回同一个 GiteaStatus；status 四态、tea/gitIdentity
 * 三态与事实 messages 都只在这里推导（Server 不重算）。
 *
 * configure 异步：立即返回 status="configuring" + step，后台按
 * queued → netrc → git-identity → tea-install → tea-login 执行；进程内单飞 + generation
 * （clear 或 giteaUrl 变化会作废旧任务）；任务总期限 240s，每步开始/每次写盘前检查。
 * git 身份只补缺失、不覆盖；clear 只删 beecodeai- 命名空间的 tea login 与目标 host 的 netrc。
 */

const execFileAsync = promisify(execFile)
const NETRC_FILE = '.netrc'
/** 设备 tea 固定版本；metadata tools[] 里版本不一致的一律不选。 */
export const TEA_PINNED_VERSION = '0.16.0'
const TEA_DOWNLOAD_TIMEOUT_MS = 90_000
/** 单次 configure 的总期限（覆盖各步超时之和并留余量）。 */
export const GITEA_CONFIGURE_TOTAL_TIMEOUT_MS = 240_000
const TEA_MAX_BYTES = 64 * 1024 * 1024
const METADATA_MAX_BYTES = 4 * 1024 * 1024
const COMMAND_TIMEOUT_MS = 20_000
const TEA_LOGIN_TIMEOUT_MS = 30_000

export type GiteaStep = 'queued' | 'netrc' | 'git-identity' | 'tea-install' | 'tea-login'
export type GiteaTeaState = 'missing' | 'installed' | 'loggedIn'
export type GiteaGitIdentity = 'unset' | 'setOwner' | 'setOther'
export type GiteaStatusValue = 'not-configured' | 'configuring' | 'partial' | 'ready'

export interface GiteaMessage {
  level: 'info' | 'warning' | 'error'
  code: string
  message: string
}

/** 对外唯一合同：daemon 三个 RPC 与 Server 三个接口同形。 */
export interface GiteaStatus {
  status: GiteaStatusValue
  giteaUsername?: string
  tea: GiteaTeaState
  gitIdentity: GiteaGitIdentity
  messages: GiteaMessage[]
  step?: GiteaStep
}

export interface GiteaConfigureInput {
  giteaUrl: string
  giteaUsername: string
  token: string
  gitUserName: string
  gitUserEmail: string
}

export interface GiteaStatusInput {
  giteaUrl?: string
  gitUserName?: string
  gitUserEmail?: string
}

export interface GiteaClearInput {
  giteaUrl: string
  gitUserName?: string
  gitUserEmail?: string
}

export interface GiteaServiceOptions {
  serverUrl?: string | null
  buildId?: string | null
  platform?: NodeJS.Platform
  arch?: string
  environment?: Readonly<Record<string, string>>
  fetchImpl?: typeof fetch
  now?: () => number
  /** 进度观察；测试用于在步骤之间暂停。 */
  onStep?: (step: GiteaStep) => void | Promise<void>
}

/** 单步实际超时：不超过任务剩余时间。导出以便纯函数单测。 */
export function clampStepTimeoutMs(defaultMs: number, remainingMs: number): number {
  return Math.max(0, Math.min(defaultMs, remainingMs))
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 用户可见 message 只留短句；原始 error（含命令与绝对路径）只进 daemon 日志，
 * 用 `beecodeai daemon logs` 查看。tea 的 token 只经 env 传入、不在 argv；
 * secret 仅对 stderr 回显做兜底脱敏。
 */
function logGiteaFailure(scene: string, error: unknown, secret?: string): void {
  const detail = messageOf(error)
  console.warn(`[gitea] ${scene}: ${secret ? detail.replaceAll(secret, '[REDACTED]') : detail}`)
}

/** HOME 缺失时按 daemon 现有 Windows 口径回退 USERPROFILE / HOMEDRIVE+HOMEPATH。 */
export function resolveHomeDir(environment: Readonly<Record<string, string>>): string | null {
  const home = environment.HOME?.trim()
  if (home) return home
  const userProfile = environment.USERPROFILE?.trim()
  if (userProfile) return userProfile
  const drive = environment.HOMEDRIVE?.trim()
  const path = environment.HOMEPATH?.trim()
  if (drive && path) return drive + path
  return homedir() || null
}

// ── .netrc（唯一格式真源，纯函数可单测） ──

const NETRC_KEYWORD = /^\s*(machine|default|macdef)\b/

function netrcBlocks(lines: string[]): Array<{ start: number; end: number; host: string | null }> {
  const starts: number[] = []
  for (let i = 0; i < lines.length; i += 1) if (NETRC_KEYWORD.test(lines[i] ?? '')) starts.push(i)
  const blocks: Array<{ start: number; end: number; host: string | null }> = []
  for (let k = 0; k < starts.length; k += 1) {
    const start = starts[k] ?? 0
    const end = k + 1 < starts.length ? (starts[k + 1] ?? lines.length) : lines.length
    const matched = (lines[start] ?? '').match(/^\s*machine\s+(\S+)/)
    blocks.push({ start, end, host: matched ? (matched[1] ?? null) : null })
  }
  return blocks
}

/** 只裁尾部空白，保留内部空行——netrc 的 macdef 宏体以空行结束，折叠空行会破坏宏。 */
function normalizeNetrc(text: string): string {
  if (text.trim().length === 0) return ''
  return `${text.replace(/\s+$/, '')}\n`
}

export function readNetrcEntry(
  content: string,
  hostname: string,
): { login: string; password: string } | null {
  const lines = content.split('\n')
  for (const block of netrcBlocks(lines)) {
    if (block.host !== hostname) continue
    const tokens = lines.slice(block.start, block.end).join(' ').split(/\s+/).filter(Boolean)
    let login = ''
    let password = ''
    for (let i = 0; i < tokens.length; i += 1) {
      if (tokens[i] === 'login' && tokens[i + 1]) {
        login = tokens[i + 1] ?? ''
        i += 1
      } else if (tokens[i] === 'password' && tokens[i + 1]) {
        password = tokens[i + 1] ?? ''
        i += 1
      }
    }
    return login.length > 0 ? { login, password } : null
  }
  return null
}

export function removeNetrcEntry(
  content: string,
  hostname: string,
): { content: string; removed: boolean } {
  const lines = content.split('\n')
  const targets = netrcBlocks(lines).filter((block) => block.host === hostname)
  if (targets.length === 0) return { content, removed: false }
  const kept = [...lines]
  // 从后往前删，保证前面块的 start/end 仍有效；同 host 的块全部删除（含重复条目）。
  for (let i = targets.length - 1; i >= 0; i -= 1) {
    const block = targets[i]
    if (block) kept.splice(block.start, block.end - block.start)
  }
  return { content: normalizeNetrc(kept.join('\n')), removed: true }
}

/** 保留其它 machine 条目，只替换/追加目标 host 的块（netrc 只按 hostname 匹配，不含端口）。 */
export function upsertNetrc(
  content: string,
  hostname: string,
  login: string,
  password: string,
): string {
  const without = removeNetrcEntry(content, hostname).content
  const base = without.trim().length === 0 ? '' : `${without.replace(/\s+$/, '')}\n`
  return `${base}machine ${hostname} login ${login} password ${password}\n`
}

// ── tea config.yml（读/删；写用官方 CLI） ──

export interface TeaLoginRecord {
  name: string
  url: string
  host: string
}

export function readTeaLogins(raw: string): TeaLoginRecord[] {
  let doc: unknown
  try {
    doc = parseYaml(raw)
  } catch {
    return []
  }
  if (!doc || typeof doc !== 'object') return []
  const logins = (doc as { logins?: unknown }).logins
  if (!Array.isArray(logins)) return []
  const out: TeaLoginRecord[] = []
  for (const entry of logins) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    const name = typeof record.name === 'string' ? record.name.trim() : ''
    const url = typeof record.url === 'string' ? record.url : ''
    if (name.length === 0 || url.length === 0) continue
    try {
      out.push({ name, url, host: new URL(url).host })
    } catch {
      // 忽略非法 url 条目
    }
  }
  return out
}

/** 移除指定 name 的 login（tea 不可用时的兜底），保留其它内容。 */
export function removeTeaLogins(
  raw: string,
  names: ReadonlySet<string>,
): { content: string; removed: string[] } {
  let doc: unknown
  try {
    doc = parseYaml(raw)
  } catch {
    return { content: raw, removed: [] }
  }
  if (!doc || typeof doc !== 'object' || !Array.isArray((doc as { logins?: unknown }).logins))
    return { content: raw, removed: [] }
  const source = doc as Record<string, unknown>
  const kept: unknown[] = []
  const removed: string[] = []
  for (const entry of source.logins as unknown[]) {
    const name =
      entry &&
      typeof entry === 'object' &&
      typeof (entry as Record<string, unknown>).name === 'string'
        ? String((entry as Record<string, unknown>).name).trim()
        : ''
    if (name.length > 0 && names.has(name)) {
      removed.push(name)
      continue
    }
    kept.push(entry)
  }
  if (removed.length === 0) return { content: raw, removed }
  // 兜底路径整份重写 YAML，会丢注释；tea 可用时走 CLI，不触发这里。
  return { content: stringifyYaml({ ...source, logins: kept }), removed }
}

// ── 制品（tea 下载） ──

export interface TeaToolEntry {
  tool: 'tea'
  version: string
  platform: string
  arch: string
  file: string
  sha256: string
}

export function canonicalTeaPlatform(platform: NodeJS.Platform): string {
  if (platform === 'darwin') return 'macos'
  if (platform === 'win32') return 'windows'
  return 'linux'
}

export function selectTeaTool(tools: unknown, platform: string, arch: string): TeaToolEntry | null {
  if (!Array.isArray(tools)) return null
  for (const entry of tools) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    if (record.tool !== 'tea' || record.platform !== platform || record.arch !== arch) continue
    if (record.version !== TEA_PINNED_VERSION) continue
    if (
      typeof record.file !== 'string' ||
      typeof record.sha256 !== 'string' ||
      typeof record.version !== 'string'
    )
      continue
    return {
      tool: 'tea',
      version: record.version,
      platform,
      arch,
      file: record.file,
      sha256: record.sha256,
    }
  }
  return null
}

/** tea 制品文件名合法性：只允许纯文件名，防 `../` 逃出 /dl 目录。 */
export function validateTeaToolFile(file: string): string | null {
  if (file.length === 0) return 'tea 制品文件名为空'
  if (file.includes('/') || file.includes('\\')) return 'tea 制品文件名不能包含路径分隔符'
  if (file === '.' || file === '..' || file.includes('..')) return 'tea 制品文件名不能包含 ..'
  if (/^[A-Za-z]:/.test(file)) return 'tea 制品文件名不能是绝对路径'
  return null
}

function validateBuildId(buildId: string): string | null {
  if (buildId.length === 0) return '构建 ID 为空'
  if (buildId.includes('/') || buildId.includes('\\') || buildId.includes('..'))
    return '构建 ID 非法'
  return null
}

/** 构造 /dl/<buildId>/<file> 下载 URL，并强校验不越出该目录。 */
export function resolveTeaDownloadUrl(serverUrl: string, buildId: string, file: string): string {
  const buildIssue = validateBuildId(buildId)
  if (buildIssue) throw new Error(buildIssue)
  const fileIssue = validateTeaToolFile(file)
  if (fileIssue) throw new Error(fileIssue)
  const url = new URL('/dl/' + buildId + '/' + file, serverUrl)
  if (!url.pathname.startsWith('/dl/' + buildId + '/'))
    throw new Error('tea 制品 URL 越出 /dl 目录')
  return url.toString()
}

// ── 运行时辅助 ──

async function readTextFileOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function writeFileAtomicMode(
  path: string,
  content: string | Uint8Array,
  mode: number,
): Promise<void> {
  const directory = dirname(path)
  await mkdir(directory, { recursive: true })
  const tmp = join(directory, `.${randomUUID()}.tmp`)
  await writeFile(tmp, content, { mode })
  try {
    await chmod(tmp, mode)
  } catch {
    // Windows 上 chmod 可能不可用
  }
  await rename(tmp, path)
  try {
    await chmod(path, mode)
  } catch {
    // 同上
  }
}

async function runCommand(
  executable: string,
  args: string[],
  env: Readonly<Record<string, string>>,
  cwd: string,
  timeoutMs = COMMAND_TIMEOUT_MS,
): Promise<{ stdout: string; stderr: string }> {
  return (await execFileAsync(executable, args, {
    env,
    cwd,
    timeout: timeoutMs > 0 ? timeoutMs : 1,
    maxBuffer: 8 * 1024 * 1024,
    encoding: 'utf8',
  })) as unknown as { stdout: string; stderr: string }
}

async function gitConfigGet(
  key: string,
  env: Readonly<Record<string, string>>,
  cwd: string,
  timeoutMs = COMMAND_TIMEOUT_MS,
): Promise<string | null> {
  try {
    const { stdout } = await runCommand(
      'git',
      ['config', '--global', '--get', key],
      env,
      cwd,
      timeoutMs,
    )
    const value = stdout.trim()
    return value.length > 0 ? value : null
  } catch (error) {
    // 只有「键不存在」（exit 1）才是未设置；权限/损坏等其它错误必须上抛，
    // 由调用方决定（configure 走 gitea_git_identity_failed，不改写用户配置）。
    if ((error as { code?: unknown }).code === 1) return null
    throw error
  }
}

/** status 读取用：任何 git 读取失败都退化为「未设置」，不阻塞状态展示。 */
async function gitConfigGetOrNull(
  key: string,
  env: Readonly<Record<string, string>>,
  cwd: string,
): Promise<string | null> {
  try {
    return await gitConfigGet(key, env, cwd)
  } catch {
    return null
  }
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

async function fetchBytes(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number,
  maxBytes: number,
): Promise<Uint8Array> {
  let response: Response
  try {
    response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs > 0 ? timeoutMs : 1) })
  } catch {
    throw new Error(`请求 ${url} 失败`)
  }
  if (!response.ok) throw new Error(`请求 ${url} 返回 ${response.status}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (bytes.byteLength > maxBytes) throw new Error('tea 程序超过大小上限')
  return bytes
}

async function resolveServiceEnvironment(
  options: GiteaServiceOptions,
): Promise<Record<string, string>> {
  if (options.environment) return { ...options.environment }
  return { ...(await getLoginEnvironment(getBeecodeaiDir())) }
}

async function hasTeaLogin(
  env: Readonly<Record<string, string>>,
  platform: NodeJS.Platform,
  name: string,
  host: string,
): Promise<boolean> {
  const configPath = teaConfigPathForEnvironment(platform, env)
  if (!configPath) return false
  const raw = await readTextFileOrNull(configPath)
  if (raw === null) return false
  return readTeaLogins(raw).some((login) => login.name === name && login.host === host)
}

interface EnsureTeaResult {
  teaBin: string | null
  warning?: string
}

async function verifyTeaExecutable(
  bin: string,
  env: Readonly<Record<string, string>>,
  cwd: string,
  timeoutMs = COMMAND_TIMEOUT_MS,
): Promise<boolean> {
  try {
    await runCommand(bin, ['--version'], env, cwd, timeoutMs)
    return true
  } catch {
    return false
  }
}

async function ensureTea(
  env: Readonly<Record<string, string>>,
  options: GiteaServiceOptions,
  home: string,
  cwd: string,
  remainingMs: () => number,
  isCurrent: () => boolean,
): Promise<EnsureTeaResult> {
  const pathTea = resolveRealBin('tea', { pathEnv: env.PATH ?? '' })
  if (
    pathTea &&
    (await verifyTeaExecutable(
      pathTea,
      env,
      cwd,
      clampStepTimeoutMs(COMMAND_TIMEOUT_MS, remainingMs()),
    ))
  )
    return { teaBin: pathTea }
  const unusableWarning = pathTea ? 'PATH 中的 tea 无法执行，已尝试重新安装。' : ''
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const serverUrl = options.serverUrl ?? null
  const buildId = options.buildId !== undefined ? options.buildId : (embeddedBuildId ?? null)
  if (!serverUrl || !buildId)
    return {
      teaBin: null,
      warning: unusableWarning + '当前电脑端构建未包含 tea 程序，请升级 Daemon 后重试',
    }
  try {
    const buildIssue = validateBuildId(buildId)
    if (buildIssue) throw new Error(buildIssue)
    const fetchImpl = options.fetchImpl ?? fetch
    const metadataUrl = new URL(`/dl/${buildId}/metadata.json`, serverUrl).toString()
    const metadataBytes = await fetchBytes(
      fetchImpl,
      metadataUrl,
      clampStepTimeoutMs(20_000, remainingMs()),
      METADATA_MAX_BYTES,
    )
    let metadata: unknown
    try {
      metadata = JSON.parse(Buffer.from(metadataBytes).toString('utf8'))
    } catch {
      throw new Error('metadata.json 不是合法 JSON')
    }
    if (
      !metadata ||
      typeof metadata !== 'object' ||
      (metadata as { buildId?: unknown }).buildId !== buildId
    )
      throw new Error('metadata.json 与本机构建不一致')
    const tool = selectTeaTool(
      (metadata as { tools?: unknown }).tools,
      canonicalTeaPlatform(platform),
      arch,
    )
    if (!tool)
      return {
        teaBin: null,
        warning: unusableWarning + '当前电脑端构建未包含 tea 程序，请升级 Daemon 后重试',
      }
    const fileUrl = resolveTeaDownloadUrl(serverUrl, buildId, tool.file)
    const bytes = await fetchBytes(
      fetchImpl,
      fileUrl,
      clampStepTimeoutMs(TEA_DOWNLOAD_TIMEOUT_MS, remainingMs()),
      TEA_MAX_BYTES,
    )
    if (sha256Hex(bytes) !== tool.sha256)
      return {
        teaBin: null,
        warning: unusableWarning + 'tea 下载校验失败，请重试或升级 Daemon',
      }
    const binaryName = platform === 'win32' ? 'tea.exe' : 'tea'
    // 写盘前校验 generation：clear / URL 变化后旧任务不得再落二进制。
    if (!isCurrent()) return { teaBin: null }
    await writeFileAtomicMode(join(productBinDir(platform, home), binaryName), bytes, 0o755)
    const resolved = resolveRealBin('tea', { pathEnv: env.PATH ?? '' })
    if (!resolved)
      return { teaBin: null, warning: unusableWarning + 'tea 安装后仍无法解析，请重试' }
    if (
      !(await verifyTeaExecutable(
        resolved,
        env,
        cwd,
        clampStepTimeoutMs(COMMAND_TIMEOUT_MS, remainingMs()),
      ))
    )
      return { teaBin: null, warning: unusableWarning + 'tea 安装后无法执行，请重试' }
    return { teaBin: resolved }
  } catch (error) {
    logGiteaFailure('tea 安装失败', error)
    return { teaBin: null, warning: unusableWarning + 'tea 安装失败，请重试或升级 Daemon' }
  }
}

// ── 对外 RPC 实现 ──

interface GiteaFacts {
  configured: boolean
  giteaUsername?: string
  tea: GiteaTeaState
  gitIdentity: GiteaGitIdentity
}

interface ConfigureSlot {
  generation: number
  giteaUrl: string
  giteaUsername?: string
  running: boolean
  step?: GiteaStep
  deadlineAt: number
  signals: { error?: GiteaMessage; warning?: GiteaMessage; info?: GiteaMessage }
  teaFailure?: { code: 'gitea_tea_missing' | 'gitea_tea_login_missing'; detail: string }
}

let current: ConfigureSlot | null = null
let generation = 0

/** 仅测试用：重置进程内单飞槽位。 */
export function resetGiteaServiceState(): void {
  current = null
  generation = 0
}

function giteaTarget(
  giteaUrl: string | undefined,
): { hostname: string; host: string; origin: string } | null {
  if (!giteaUrl) return null
  try {
    const url = new URL(giteaUrl)
    return { hostname: url.hostname, host: url.host, origin: url.origin }
  } catch {
    return null
  }
}

/** 从磁盘事实算出 configured / tea / gitIdentity；不推断 configuring（由槽位决定）。 */
async function readFacts(
  input: { giteaUrl?: string; gitUserName?: string; gitUserEmail?: string },
  env: Readonly<Record<string, string>>,
  platform: NodeJS.Platform,
  home: string | null,
  cwd: string,
): Promise<GiteaFacts> {
  const target = giteaTarget(input.giteaUrl)
  const pathTea = resolveRealBin('tea', { pathEnv: env.PATH ?? '' })
  const teaInstalled = pathTea !== null && (await verifyTeaExecutable(pathTea, env, cwd))

  let configured = false
  let giteaUsername: string | undefined
  let teaLoggedIn = false
  if (target && home) {
    const entry = readNetrcEntry(
      (await readTextFileOrNull(join(home, NETRC_FILE))) ?? '',
      target.hostname,
    )
    configured = entry !== null
    if (entry) giteaUsername = entry.login
  }
  if (target && teaInstalled)
    teaLoggedIn = await hasTeaLogin(env, platform, teaLoginName(target.host), target.host)
  const tea: GiteaTeaState = !teaInstalled ? 'missing' : teaLoggedIn ? 'loggedIn' : 'installed'

  const name = await gitConfigGetOrNull('user.name', env, cwd)
  const email = await gitConfigGetOrNull('user.email', env, cwd)
  const ownerKnown = Boolean(input.gitUserName && input.gitUserEmail)
  const gitIdentity: GiteaGitIdentity =
    !name || !email
      ? 'unset'
      : ownerKnown && name === input.gitUserName && email === input.gitUserEmail
        ? 'setOwner'
        : 'setOther'

  return { configured, ...(giteaUsername ? { giteaUsername } : {}), tea, gitIdentity }
}

function withDetail(base: string, detail: string | undefined): string {
  return detail ? `${base}（${detail}）` : base
}

function buildMessages(facts: GiteaFacts, slot: ConfigureSlot | null): GiteaMessage[] {
  const out: GiteaMessage[] = []
  const detail = (code: 'gitea_tea_missing' | 'gitea_tea_login_missing') =>
    slot?.teaFailure?.code === code ? slot.teaFailure.detail : undefined
  if (facts.tea === 'missing')
    out.push({
      level: 'warning',
      code: 'gitea_tea_missing',
      message: withDetail('tea 未安装，PR 功能不可用', detail('gitea_tea_missing')),
    })
  else if (facts.tea === 'installed')
    out.push({
      level: 'warning',
      code: 'gitea_tea_login_missing',
      message: withDetail('tea 未登录，PR 功能不可用', detail('gitea_tea_login_missing')),
    })
  for (const signal of [slot?.signals.error, slot?.signals.warning, slot?.signals.info])
    if (signal) out.push(signal)
  const order: Record<GiteaMessage['level'], number> = { error: 0, warning: 1, info: 2 }
  return out.sort((a, b) => order[a.level] - order[b.level])
}

function buildStatus(facts: GiteaFacts, slot: ConfigureSlot | null): GiteaStatus {
  const running = slot?.running === true
  const status: GiteaStatusValue = running
    ? 'configuring'
    : !facts.configured
      ? 'not-configured'
      : facts.tea !== 'loggedIn' || facts.gitIdentity === 'unset'
        ? 'partial'
        : 'ready'
  const username = running ? slot?.giteaUsername : facts.giteaUsername
  return {
    status,
    ...(username ? { giteaUsername: username } : {}),
    tea: facts.tea,
    gitIdentity: facts.gitIdentity,
    messages: buildMessages(facts, slot),
    ...(running && slot?.step ? { step: slot.step } : {}),
  }
}

/**
 * 读设备事实 + 匹配槽位。任务在读盘期间结束时，上面读到的 facts 会落后于 slot.running，
 * 这里重读一次，保证返回的 status 与 facts 来自同一个终态。
 */
async function readStatusFacts(
  input: { giteaUrl?: string; gitUserName?: string; gitUserEmail?: string },
  env: Readonly<Record<string, string>>,
  platform: NodeJS.Platform,
  home: string | null,
  cwd: string,
): Promise<{ facts: GiteaFacts; slot: ConfigureSlot | null }> {
  const target = giteaTarget(input.giteaUrl)
  const resolveSlot = () =>
    current && target && current.giteaUrl === target.origin ? current : null
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const wasRunning = resolveSlot()?.running === true
    const facts = await readFacts(input, env, platform, home, cwd)
    const slot = resolveSlot()
    if (!wasRunning || slot?.running === true) return { facts, slot }
  }
  return { facts: await readFacts(input, env, platform, home, cwd), slot: resolveSlot() }
}

export async function startGiteaConfigure(
  input: GiteaConfigureInput,
  options: GiteaServiceOptions = {},
): Promise<GiteaStatus> {
  const env = await resolveServiceEnvironment(options)
  const platform = options.platform ?? process.platform
  const home = resolveHomeDir(env)
  const cwd = getBeecodeaiDir()
  const target = giteaTarget(input.giteaUrl)
  if (!target) throw new RpcError('GiteaConfigureFailed', 'Gitea 地址非法')
  const now = options.now ?? Date.now
  const url = target.origin

  if (current?.running && current.giteaUrl === url) {
    const resolved = await readStatusFacts(input, env, platform, home, cwd)
    return buildStatus(resolved.facts, resolved.slot)
  }

  // 先读事实再启动任务：首个响应固定是槽位的 configuring/queued 快照，
  // 不因为任务跑得快就返回 ready/partial。
  const factsBefore = await readFacts(input, env, platform, home, cwd)
  generation += 1
  const slot: ConfigureSlot = {
    generation,
    giteaUrl: url,
    giteaUsername: input.giteaUsername,
    running: true,
    step: 'queued',
    deadlineAt: now() + GITEA_CONFIGURE_TOTAL_TIMEOUT_MS,
    signals: {},
  }
  current = slot
  const first = buildStatus(factsBefore, slot)
  void runConfigureTask(slot, input, options, env, platform, home, cwd).catch(() => {
    if (slot.generation === generation && current === slot) {
      slot.running = false
      slot.step = undefined
      slot.signals.error = {
        level: 'error',
        code: 'gitea_daemon_configure_failed',
        message: '配置失败：未知错误',
      }
    }
  })
  return first
}

async function runConfigureTask(
  slot: ConfigureSlot,
  input: GiteaConfigureInput,
  options: GiteaServiceOptions,
  env: Readonly<Record<string, string>>,
  platform: NodeJS.Platform,
  home: string | null,
  cwd: string,
): Promise<void> {
  const now = options.now ?? Date.now
  const target = giteaTarget(input.giteaUrl)
  if (!target) throw new RpcError('GiteaConfigureFailed', 'Gitea 地址非法')
  const isCurrent = () => slot.generation === generation && current === slot
  const remaining = () => slot.deadlineAt - now()
  const finish = (error?: GiteaMessage) => {
    if (!isCurrent()) return
    slot.running = false
    slot.step = undefined
    if (error) slot.signals.error = error
  }
  const timeoutError = (): GiteaMessage => ({
    level: 'error',
    code: 'gitea_configure_timeout',
    message: `配置超时（${slot.step ?? 'queued'}）`,
  })
  const beginStep = async (step: GiteaStep): Promise<boolean> => {
    await options.onStep?.(step)
    if (!isCurrent()) return false
    slot.step = step
    return true
  }

  if (!(await beginStep('netrc'))) return
  if (remaining() <= 0) return finish(timeoutError())
  if (!home)
    return finish({
      level: 'error',
      code: 'gitea_daemon_configure_failed',
      message: '配置失败：无法解析本机 HOME',
    })
  try {
    const netrcPath = join(home, NETRC_FILE)
    const existing = (await readTextFileOrNull(netrcPath)) ?? ''
    if (!isCurrent()) return
    await writeFileAtomicMode(
      netrcPath,
      upsertNetrc(existing, target.hostname, input.giteaUsername, input.token),
      0o600,
    )
  } catch (error) {
    logGiteaFailure('写入 .netrc 失败', error)
    return finish({
      level: 'error',
      code: 'gitea_daemon_configure_failed',
      message: '配置失败：写入 .netrc 失败，请重试',
    })
  }

  if (!(await beginStep('git-identity'))) return
  if (remaining() <= 0) return finish(timeoutError())
  try {
    const beforeName = await gitConfigGet(
      'user.name',
      env,
      cwd,
      clampStepTimeoutMs(COMMAND_TIMEOUT_MS, remaining()),
    )
    const beforeEmail = await gitConfigGet(
      'user.email',
      env,
      cwd,
      clampStepTimeoutMs(COMMAND_TIMEOUT_MS, remaining()),
    )
    if (!isCurrent()) return
    if (beforeName && beforeEmail) {
      slot.signals.info = {
        level: 'info',
        code: 'gitea_git_identity_kept',
        message: '本机已有全局 git 身份，已保留你的配置',
      }
    } else {
      if (!beforeName) {
        await runCommand(
          'git',
          ['config', '--global', 'user.name', input.gitUserName],
          env,
          cwd,
          clampStepTimeoutMs(COMMAND_TIMEOUT_MS, remaining()),
        )
        if (!isCurrent()) return
      }
      if (!beforeEmail) {
        await runCommand(
          'git',
          ['config', '--global', 'user.email', input.gitUserEmail],
          env,
          cwd,
          clampStepTimeoutMs(COMMAND_TIMEOUT_MS, remaining()),
        )
        if (!isCurrent()) return
      }
    }
  } catch (error) {
    logGiteaFailure('设置全局 git 身份失败', error)
    if (isCurrent())
      slot.signals.warning = {
        level: 'warning',
        code: 'gitea_git_identity_failed',
        message: '未找到 git 或设置全局 git 身份失败；安装 git 后重新配置',
      }
  }

  if (!(await beginStep('tea-install'))) return
  if (remaining() <= 0) return finish(timeoutError())
  const tea = await ensureTea(env, options, home, cwd, remaining, isCurrent)
  if (!isCurrent()) return
  if (tea.warning) slot.teaFailure = { code: 'gitea_tea_missing', detail: tea.warning }

  if (!(await beginStep('tea-login'))) return
  if (remaining() <= 0) return finish(timeoutError())
  if (tea.teaBin) {
    const name = teaLoginName(target.host)
    try {
      try {
        await runCommand(
          tea.teaBin,
          ['login', 'delete', name],
          env,
          cwd,
          clampStepTimeoutMs(TEA_LOGIN_TIMEOUT_MS, remaining()),
        )
      } catch {
        // 不存在即忽略
      }
      if (!isCurrent()) return
      await runCommand(
        tea.teaBin,
        ['login', 'add', '--name', name, '--url', target.origin],
        { ...env, GITEA_SERVER_TOKEN: input.token },
        cwd,
        clampStepTimeoutMs(TEA_LOGIN_TIMEOUT_MS, remaining()),
      )
      const loggedIn = await hasTeaLogin(env, platform, name, target.host)
      if (!loggedIn)
        slot.teaFailure = { code: 'gitea_tea_login_missing', detail: '登录未写入，请重试' }
    } catch (error) {
      logGiteaFailure('tea 登录失败', error, input.token)
      if (isCurrent())
        slot.teaFailure = {
          code: 'gitea_tea_login_missing',
          detail: 'tea 命令执行失败，请重试',
        }
    }
  } else if (!slot.teaFailure) {
    slot.teaFailure = { code: 'gitea_tea_missing', detail: 'tea 不可用' }
  }

  finish()
}

export async function giteaStatus(
  input: GiteaStatusInput,
  options: GiteaServiceOptions = {},
): Promise<GiteaStatus> {
  const env = await resolveServiceEnvironment(options)
  const platform = options.platform ?? process.platform
  const home = resolveHomeDir(env)
  const cwd = getBeecodeaiDir()
  const resolved = await readStatusFacts(input, env, platform, home, cwd)
  return buildStatus(resolved.facts, resolved.slot)
}

export async function giteaClear(
  input: GiteaClearInput,
  options: GiteaServiceOptions = {},
): Promise<GiteaStatus> {
  const env = await resolveServiceEnvironment(options)
  const platform = options.platform ?? process.platform
  const home = resolveHomeDir(env)
  const cwd = getBeecodeaiDir()
  const target = giteaTarget(input.giteaUrl)
  if (!target) throw new RpcError('GiteaClearFailed', 'Gitea 地址非法')

  // 作废在跑任务，避免清完又被 tea-login 写回。
  generation += 1
  if (current) {
    current.running = false
    current.step = undefined
    current.signals = {}
    current.teaFailure = undefined
  }
  current = null

  const notCleared: string[] = []

  if (!home) {
    notCleared.push('无法解析 HOME，未清理 .netrc 与 tea 登录')
  } else {
    try {
      const netrcPath = join(home, NETRC_FILE)
      const existing = await readTextFileOrNull(netrcPath)
      if (existing !== null) {
        const result = removeNetrcEntry(existing, target.hostname)
        if (result.removed) await writeFileAtomicMode(netrcPath, result.content, 0o600)
      }
    } catch (error) {
      logGiteaFailure('.netrc 未清理', error)
      notCleared.push('.netrc 未清理')
    }
  }

  try {
    const configPath = teaConfigPathForEnvironment(platform, env)
    const raw = configPath ? await readTextFileOrNull(configPath) : null
    const ourNames = raw
      ? readTeaLogins(raw)
          .filter((login) => login.name.startsWith(BEECODEAI_TEA_LOGIN_PREFIX))
          .map((login) => login.name)
      : []
    if (ourNames.length > 0) {
      const pathTea = resolveRealBin('tea', { pathEnv: env.PATH ?? '' })
      const teaBin = pathTea && (await verifyTeaExecutable(pathTea, env, cwd)) ? pathTea : null
      if (teaBin) {
        for (const name of new Set(ourNames)) {
          try {
            await runCommand(teaBin, ['login', 'delete', name], env, cwd, TEA_LOGIN_TIMEOUT_MS)
          } catch (error) {
            logGiteaFailure('删除 tea 登录失败', error)
            notCleared.push(`tea 登录 ${name} 未删除`)
          }
        }
      } else if (configPath && raw !== null) {
        const result = removeTeaLogins(raw, new Set(ourNames))
        if (result.removed.length > 0) await writeFileAtomicMode(configPath, result.content, 0o600)
        else notCleared.push('tea 登录未删除')
      }
    }
  } catch (error) {
    logGiteaFailure('tea 登录未清理', error)
    notCleared.push('tea 登录未清理')
  }

  const facts = await readFacts(input, env, platform, home, cwd)
  if (notCleared.length > 0) {
    current = {
      generation,
      giteaUrl: target.origin,
      running: false,
      deadlineAt: 0,
      signals: {
        error: {
          level: 'error',
          code: 'gitea_device_not_cleared',
          message: `本机凭据未完全清除：${notCleared.join('；')}`,
        },
      },
    }
  }
  return buildStatus(facts, current)
}
