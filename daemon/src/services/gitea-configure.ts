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
 * configure 顺序：netrc（硬）→ git 身份（软）→ tea 安装（软）→ tea 登录（软）；
 * 只有 netrc 写失败抛错，其余失败都进 warnings 并各自带布尔，不整单失败。
 * clear 只删 beecodeai- 命名空间的 tea login 与目标 host 的 netrc 条目，不动用户其它 login。
 */

const execFileAsync = promisify(execFile)
const NETRC_FILE = '.netrc'
/** 设备 tea 固定版本；metadata tools[] 里版本不一致的一律不选。 */
export const TEA_PINNED_VERSION = '0.16.0'
const TEA_DOWNLOAD_TIMEOUT_MS = 90_000
const TEA_MAX_BYTES = 64 * 1024 * 1024
const METADATA_MAX_BYTES = 4 * 1024 * 1024
const COMMAND_TIMEOUT_MS = 20_000
const TEA_LOGIN_TIMEOUT_MS = 30_000

export interface GiteaConfigureInput {
  giteaUrl: string
  username: string
  token: string
  userName: string
  userEmail: string
}

export interface GiteaStatusInput {
  giteaUrl?: string
  userName?: string
  userEmail?: string
}

export interface GiteaClearInput {
  giteaUrl: string
}

export interface GiteaConfigureResult {
  ok: true
  configuredAt: number
  teaInstalled: boolean
  teaLoginConfigured: boolean
  gitIdentityConfigured: boolean
  warnings: string[]
}

export interface GiteaStatusResult {
  configured: boolean
  username?: string
  teaInstalled: boolean
  teaLoginConfigured: boolean
  gitIdentityConfigured: boolean
  warnings: string[]
}

export interface GiteaClearResult {
  ok: true
  netrcCleared: boolean
  teaLoginCleared: boolean
  warnings: string[]
}

export interface GiteaServiceOptions {
  serverUrl?: string | null
  buildId?: string | null
  platform?: NodeJS.Platform
  arch?: string
  environment?: Readonly<Record<string, string>>
  fetchImpl?: typeof fetch
  now?: () => number
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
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
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    encoding: 'utf8',
  })) as unknown as { stdout: string; stderr: string }
}

async function gitConfigGet(
  key: string,
  env: Readonly<Record<string, string>>,
  cwd: string,
): Promise<string | null> {
  try {
    const { stdout } = await runCommand('git', ['config', '--global', '--get', key], env, cwd)
    const value = stdout.trim()
    return value.length > 0 ? value : null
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
    response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) })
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
): Promise<boolean> {
  try {
    await runCommand(bin, ['--version'], env, cwd)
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
): Promise<EnsureTeaResult> {
  const pathTea = resolveRealBin('tea', { pathEnv: env.PATH ?? '' })
  if (pathTea && (await verifyTeaExecutable(pathTea, env, cwd))) return { teaBin: pathTea }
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
    const metadataBytes = await fetchBytes(fetchImpl, metadataUrl, 20_000, METADATA_MAX_BYTES)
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
    const bytes = await fetchBytes(fetchImpl, fileUrl, TEA_DOWNLOAD_TIMEOUT_MS, TEA_MAX_BYTES)
    if (sha256Hex(bytes) !== tool.sha256)
      return {
        teaBin: null,
        warning: unusableWarning + 'tea 下载校验失败，请重试或升级 Daemon',
      }
    const binaryName = platform === 'win32' ? 'tea.exe' : 'tea'
    await writeFileAtomicMode(join(productBinDir(platform, home), binaryName), bytes, 0o755)
    const resolved = resolveRealBin('tea', { pathEnv: env.PATH ?? '' })
    if (!resolved)
      return { teaBin: null, warning: unusableWarning + 'tea 安装后仍无法解析，请重试' }
    if (!(await verifyTeaExecutable(resolved, env, cwd)))
      return { teaBin: null, warning: unusableWarning + 'tea 安装后无法执行，请重试' }
    return { teaBin: resolved }
  } catch (error) {
    return { teaBin: null, warning: unusableWarning + 'tea 安装失败：' + messageOf(error) }
  }
}

// ── 对外 RPC 实现 ──

export async function configureGitea(
  input: GiteaConfigureInput,
  options: GiteaServiceOptions = {},
): Promise<GiteaConfigureResult> {
  const env = await resolveServiceEnvironment(options)
  const platform = options.platform ?? process.platform
  const home = resolveHomeDir(env)
  if (!home) throw new RpcError('GiteaConfigureFailed', '无法解析本机 HOME')
  const cwd = getBeecodeaiDir()
  const gitea = new URL(input.giteaUrl)
  const hostname = gitea.hostname
  const host = gitea.host
  const warnings: string[] = []

  try {
    const netrcPath = join(home, NETRC_FILE)
    const existing = (await readTextFileOrNull(netrcPath)) ?? ''
    await writeFileAtomicMode(
      netrcPath,
      upsertNetrc(existing, hostname, input.username, input.token),
      0o600,
    )
  } catch (error) {
    throw new RpcError('GiteaConfigureFailed', `写入 .netrc 失败：${messageOf(error)}`)
  }

  let gitIdentityConfigured = false
  try {
    await runCommand('git', ['config', '--global', 'user.name', input.userName], env, cwd)
    await runCommand('git', ['config', '--global', 'user.email', input.userEmail], env, cwd)
    gitIdentityConfigured = true
  } catch {
    warnings.push('未找到 git 或设置全局 git 身份失败；安装 git 后重新配置')
  }

  const tea = await ensureTea(env, options, home, cwd)
  if (tea.warning) warnings.push(tea.warning)

  let teaLoginConfigured = false
  if (tea.teaBin) {
    const name = teaLoginName(host)
    try {
      try {
        await runCommand(tea.teaBin, ['login', 'delete', name], env, cwd, TEA_LOGIN_TIMEOUT_MS)
      } catch {
        // 不存在即忽略
      }
      await runCommand(
        tea.teaBin,
        ['login', 'add', '--name', name, '--url', gitea.origin],
        { ...env, GITEA_SERVER_TOKEN: input.token },
        cwd,
        TEA_LOGIN_TIMEOUT_MS,
      )
      teaLoginConfigured = await hasTeaLogin(env, platform, name, host)
      if (!teaLoginConfigured) warnings.push('tea 登录未写入，PR 相关功能暂不可用')
    } catch (error) {
      warnings.push(`tea 登录失败：${messageOf(error)}`)
    }
  } else {
    warnings.push('tea 不可用，PR 相关功能暂不可用')
  }

  return {
    ok: true,
    configuredAt: (options.now ?? Date.now)(),
    teaInstalled: tea.teaBin !== null,
    teaLoginConfigured,
    gitIdentityConfigured,
    warnings,
  }
}

export async function giteaStatus(
  input: GiteaStatusInput,
  options: GiteaServiceOptions = {},
): Promise<GiteaStatusResult> {
  const env = await resolveServiceEnvironment(options)
  const platform = options.platform ?? process.platform
  const home = resolveHomeDir(env)
  const cwd = getBeecodeaiDir()
  const warnings: string[] = []
  const pathTea = resolveRealBin('tea', { pathEnv: env.PATH ?? '' })
  const teaInstalled = pathTea !== null && (await verifyTeaExecutable(pathTea, env, cwd))

  let gitIdentityConfigured = false
  if (!input.userName || !input.userEmail) {
    warnings.push('缺少设备负责人的 git 身份信息，无法判断全局身份是否匹配')
  } else {
    const name = await gitConfigGet('user.name', env, cwd)
    const email = await gitConfigGet('user.email', env, cwd)
    gitIdentityConfigured = name === input.userName && email === input.userEmail
    if (!gitIdentityConfigured) warnings.push('全局 git 身份与设备负责人不一致')
  }

  let configured = false
  let username: string | undefined
  let teaLoginConfigured = false
  if (input.giteaUrl) {
    const gitea = new URL(input.giteaUrl)
    const hostname = gitea.hostname
    const host = gitea.host
    const entry = home
      ? readNetrcEntry((await readTextFileOrNull(join(home, NETRC_FILE))) ?? '', hostname)
      : null
    configured = entry !== null
    if (entry) username = entry.login
    if (teaInstalled)
      teaLoginConfigured = await hasTeaLogin(env, platform, teaLoginName(host), host)
  }
  return {
    configured,
    ...(username ? { username } : {}),
    teaInstalled,
    teaLoginConfigured,
    gitIdentityConfigured,
    warnings,
  }
}

export async function giteaClear(
  input: GiteaClearInput,
  options: GiteaServiceOptions = {},
): Promise<GiteaClearResult> {
  const env = await resolveServiceEnvironment(options)
  const platform = options.platform ?? process.platform
  const home = resolveHomeDir(env)
  const cwd = getBeecodeaiDir()
  const warnings: string[] = []
  const hostname = new URL(input.giteaUrl).hostname

  let netrcCleared = false
  if (!home) {
    warnings.push('无法解析本机 HOME，未清理 .netrc')
  } else {
    const netrcPath = join(home, NETRC_FILE)
    const existing = await readTextFileOrNull(netrcPath)
    if (existing === null) {
      netrcCleared = true
    } else {
      const result = removeNetrcEntry(existing, hostname)
      if (result.removed) await writeFileAtomicMode(netrcPath, result.content, 0o600)
      netrcCleared = true
    }
  }

  let teaLoginCleared = false
  const configPath = teaConfigPathForEnvironment(platform, env)
  const raw = configPath ? await readTextFileOrNull(configPath) : null
  const ourNames = raw
    ? readTeaLogins(raw)
        .filter((login) => login.name.startsWith(BEECODEAI_TEA_LOGIN_PREFIX))
        .map((login) => login.name)
    : []
  const pathTea = resolveRealBin('tea', { pathEnv: env.PATH ?? '' })
  const teaBin = pathTea && (await verifyTeaExecutable(pathTea, env, cwd)) ? pathTea : null
  if (ourNames.length === 0) {
    teaLoginCleared = true
  } else if (teaBin) {
    let allDeleted = true
    for (const name of new Set(ourNames)) {
      try {
        await runCommand(teaBin, ['login', 'delete', name], env, cwd, TEA_LOGIN_TIMEOUT_MS)
      } catch {
        allDeleted = false
      }
    }
    teaLoginCleared = allDeleted
  } else if (configPath && raw !== null) {
    const result = removeTeaLogins(raw, new Set(ourNames))
    if (result.removed.length > 0) await writeFileAtomicMode(configPath, result.content, 0o600)
    teaLoginCleared = result.removed.length > 0
  }

  return { ok: true, netrcCleared, teaLoginCleared, warnings }
}
