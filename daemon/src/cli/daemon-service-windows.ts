import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, open, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { DaemonRuntimeState } from '../daemon-runtime-state'
import { operationFailed } from './runtime'
import { probeDaemonStatus, readDeploymentRuntimeState } from './shared'
import {
  readWindowsDesktopSettings,
  windowsDesktopSettingsPath,
  writeWindowsRunAsAdmin,
} from './windows-desktop-settings'

export function windowsTaskName(deployment: string): string {
  return `BeeCodeAI Daemon ${deployment}`
}

export function windowsDaemonReadyForInstall(body: { status?: string }): boolean {
  return body.status === 'ok'
}

/**
 * 从 `netsh advfirewall firewall show rule name=all` 的输出里找回本部署的共享端口。
 *
 * 规则名 `BeeCodeAI-<部署>-<端口>` 是我们写的 ASCII，不受系统语言影响；
 * 旧版本留在 9630 上的规则也能找出来，卸载时一并清掉。
 */
export function parseSharingRulePorts(text: string, deployment: string): number[] {
  const prefix = `BeeCodeAI-${deployment}-`
  const ports = new Set<number>()
  let index = text.indexOf(prefix)
  while (index >= 0) {
    const match = /^(\d{1,5})/.exec(text.slice(index + prefix.length))
    if (match) {
      const port = Number(match[1])
      if (port > 0 && port <= 65535) ports.add(port)
    }
    index = text.indexOf(prefix, index + prefix.length)
  }
  return [...ports].sort((left, right) => left - right)
}

export type WindowsTaskState = 'Absent' | 'Disabled' | 'Ready' | 'Running'

export interface WindowsDaemonServiceResult {
  service: string
  active: boolean
  /** 本次 install 是否注册/重注册了 Scheduled Task（false 表示定义一致，未触碰任务定义）。 */
  taskRegistered?: boolean
}

/** 一次本地 /api/daemon/status 探测的原始 body 与失败原因。 */
export interface WindowsLocalStatus {
  body: Record<string, unknown> | null
  port: number | null
  portError: string | null
  httpError: string | null
  httpStatus: number | null
}

const EMPTY_LOCAL_STATUS: WindowsLocalStatus = {
  body: null,
  port: null,
  portError: null,
  httpError: null,
  httpStatus: null,
}

function registerStateFrom(body: Record<string, unknown> | null): string | null {
  const register = (body?.computerControl as { register?: { state?: string } } | undefined)
    ?.register
  return register?.state ?? null
}

export interface WindowsDaemonServiceStatus extends WindowsDaemonServiceResult {
  mode: 'scheduled-task'
  enabled: boolean
  taskState: WindowsTaskState
  health: boolean
  registered: boolean
  localStatus: WindowsLocalStatus
}

/** 原生命令执行结果；stdout 保留原始字节，供 UTF-16LE 解码。 */
export interface WindowsCommandResult {
  exitCode: number | null
  stdout: Buffer
  stderr: string
}

/** sh 风格 argv 命令执行器（argv[0] 为可执行文件）。 */
export type WindowsCommandRunner = (argv: string[]) => Promise<WindowsCommandResult>

/** schtasks /Query /XML 的解析结果。 */
export interface WindowsScheduledTask {
  exists: boolean
  enabled: boolean
  definition: WindowsRegisteredTaskDefinition | null
}

export interface WindowsDaemonServiceDependencies {
  executablePath: string
  desktopExecutablePath: string
  workingDirectory: string
  logPath: string
  taskName: string
  /** 本部署代号；卸载清共享规则时用来定位 sharing-<部署>.json，不从 taskName 反解析。 */
  deployment: string
  /** schtasks/taskkill 等原生命令执行器；以 argv 数组 mock，不再拼接 PowerShell 脚本。 */
  runCommand: WindowsCommandRunner
  /** 读取计划任务存在性、Enabled 与当前定义（一次 schtasks /Query /XML）。 */
  readTask: () => Promise<WindowsScheduledTask>
  /** 读取管理员模式设置；null 表示设置里没有 runAsAdmin，按当前任务 RunLevel 推导。 */
  readRunAsAdmin?: () => Promise<boolean | null>
  /** daemon install 迁移落盘；只在安装/用户显式切换时调用，读路径不写。 */
  writeRunAsAdmin?: (value: boolean) => Promise<void>
  readHealth: () => Promise<boolean>
  readRegistered?: () => Promise<boolean>
  /** 一次本地探测；提供时 status() 不再分别调用 readHealth/readRegistered。 */
  readLocalStatus?: (explicitPort?: number) => Promise<WindowsLocalStatus>
  /** 读 daemon.runtime.json（仅取 pid 做进程兜底清理）；缺失/损坏返回 null。 */
  readRuntimeState: () => DaemonRuntimeState | null
  /** 把 Task XML 写到临时文件并返回路径；缺省写系统临时目录。 */
  writeTaskXmlFile?: (xml: string) => Promise<string>
  /** daemon logs -f 的本地实现；缺省不可用。 */
  followLogFile?: (path: string, lineCount: number) => Promise<void>
  writeDeploymentMarker?: () => Promise<void>
  removeDeploymentMarker?: () => Promise<void>
}

export interface WindowsTaskScriptOptions {
  executablePath: string
  desktopExecutablePath: string
  workingDirectory: string
  logPath: string
  taskName: string
  /** 默认 Limited（新装零 UAC）；管理员模式显式传 Highest。 */
  runLevel?: 'Limited' | 'Highest'
}

/** Windows Scheduled Task 定义的结构化事实（唯一生成源，覆盖 XML 发出的全部字段）。 */
export interface WindowsTaskDefinition {
  taskName: string
  desktopExecutablePath: string
  arguments: string
  workingDirectory: string
  runLevel: string
  stopOnIdleEnd: boolean
  logonType: string
  triggerAtLogon: boolean
  startWhenAvailable: boolean
  allowStartIfOnBatteries: boolean
  dontStopIfGoingOnBatteries: boolean
  executionTimeLimitZero: boolean
  restartCount: number
  restartIntervalMinutes: number
  /**
   * 周期触发（TimeTrigger + Repetition）的分钟间隔；0 表示不启用周期触发。
   *
   * 用 TimeTrigger 而不是在 LogonTrigger 上挂 Repetition：实测登录触发器的重复调度
   * 要在该触发器真正触发后才开始，会话中途注册/重注册不会让它跑起来——那样 host 被杀后
   * 依然永远回不来，等于没改。
   */
  repetitionIntervalMinutes: number
  description: string
}

/**
 * 由 Task 参数派生结构化定义；generateWindowsTaskXml 与 daemon inspect
 * 的 definition 都从这里来，host 升级时用它比较是否按需重注册。
 * userId/triggerUserId 由生成器按当前用户动态写入，不入结构化定义。
 */
export function windowsTaskDefinition(options: WindowsTaskScriptOptions): WindowsTaskDefinition {
  return {
    taskName: options.taskName,
    desktopExecutablePath: options.desktopExecutablePath,
    arguments: 'supervise-daemon',
    workingDirectory: options.workingDirectory,
    runLevel: options.runLevel ?? 'Limited',
    stopOnIdleEnd: false,
    logonType: 'Interactive',
    triggerAtLogon: true,
    startWhenAvailable: true,
    allowStartIfOnBatteries: true,
    dontStopIfGoingOnBatteries: true,
    executionTimeLimitZero: true,
    restartCount: 3,
    restartIntervalMinutes: 1,
    // 每分钟一次：Task Scheduler 的 Repetition 下限就是 1 分钟。不写 Duration 表示无限重复。
    // 这是"任务结束后能被拉回来"的唯一保证——RestartOnFailure 实测对被硬杀的 host 不触发。
    repetitionIntervalMinutes: 1,
    description: 'BeeCodeAI user daemon',
  }
}

/** 已注册 Scheduled Task 的结构化事实；userId/triggerUserId 来自 XML。 */
export interface WindowsRegisteredTaskDefinition extends WindowsTaskDefinition {
  userId: string
  triggerUserId: string
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

/**
 * 当前用户；优先 DOMAIN\\user，便于 schtasks 解析。
 * 工作组机器的 USERDOMAIN 是 WORKGROUP，不是可解析的安全主体；此时改用本机名（COMPUTERNAME\\user）。
 */
export function currentWindowsUser(): string {
  const user = process.env.USERNAME?.trim() ?? ''
  if (!user) return ''
  const domain = process.env.USERDOMAIN?.trim() ?? ''
  const computer = process.env.COMPUTERNAME?.trim() ?? ''
  const qualifier = domain && domain.toUpperCase() !== 'WORKGROUP' ? domain : computer
  return qualifier ? `${qualifier}\\${user}` : user
}

function xmlRunLevel(runLevel: string): string {
  return runLevel.toLowerCase() === 'highest' ? 'HighestAvailable' : 'LeastPrivilege'
}

/**
 * 生成与 Register-ScheduledTask 语义等价的 Task Scheduler XML：
 * action/arguments、logon trigger、restart settings、execution time limit、
 * run level、working directory 全部语言无关地表达在 XML 里。
 */
export function generateWindowsTaskXml(
  options: WindowsTaskScriptOptions,
  user: string = currentWindowsUser(),
): string {
  const definition = windowsTaskDefinition(options)
  const userId = escapeXml(user)
  // 周期触发器：任务结束时每分钟重跑一次，保证被硬杀的 host 最多 1 分钟后回来。
  // StartBoundary 取固定过去时间，注册即生效；不写 Duration = 无限重复。
  const periodicTrigger =
    definition.repetitionIntervalMinutes > 0
      ? [
          '    <TimeTrigger>',
          '      <StartBoundary>2020-01-01T00:00:00</StartBoundary>',
          '      <Enabled>true</Enabled>',
          '      <Repetition>',
          `        <Interval>PT${definition.repetitionIntervalMinutes}M</Interval>`,
          '      </Repetition>',
          '    </TimeTrigger>',
        ]
      : []
  const lines = [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo>',
    `    <Description>${escapeXml(definition.description)}</Description>`,
    '  </RegistrationInfo>',
    '  <Triggers>',
    '    <LogonTrigger>',
    '      <Enabled>true</Enabled>',
    `      <UserId>${userId}</UserId>`,
    '    </LogonTrigger>',
    ...periodicTrigger,
    '  </Triggers>',
    '  <Principals>',
    '    <Principal id="Author">',
    `      <UserId>${userId}</UserId>`,
    '      <LogonType>InteractiveToken</LogonType>',
    `      <RunLevel>${xmlRunLevel(definition.runLevel)}</RunLevel>`,
    '    </Principal>',
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>' +
      String(!definition.allowStartIfOnBatteries) +
      '</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>' +
      String(!definition.dontStopIfGoingOnBatteries) +
      '</StopIfGoingOnBatteries>',
    '    <AllowHardTerminate>true</AllowHardTerminate>',
    `    <StartWhenAvailable>${String(definition.startWhenAvailable)}</StartWhenAvailable>`,
    '    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>',
    '    <AllowStartOnDemand>true</AllowStartOnDemand>',
    '    <Enabled>true</Enabled>',
    '    <Hidden>false</Hidden>',
    '    <RunOnlyIfIdle>false</RunOnlyIfIdle>',
    '    <IdleSettings>',
    `      <StopOnIdleEnd>${String(definition.stopOnIdleEnd)}</StopOnIdleEnd>`,
    '    </IdleSettings>',
    '    <WakeToRun>false</WakeToRun>',
    '    <ExecutionTimeLimit>' +
      (definition.executionTimeLimitZero ? 'PT0S' : 'PT72H') +
      '</ExecutionTimeLimit>',
    '    <Priority>7</Priority>',
    '    <RestartOnFailure>',
    `      <Interval>PT${definition.restartIntervalMinutes}M</Interval>`,
    `      <Count>${definition.restartCount}</Count>`,
    '    </RestartOnFailure>',
    '  </Settings>',
    '  <Actions Context="Author">',
    '    <Exec>',
    `      <Command>${escapeXml(definition.desktopExecutablePath)}</Command>`,
    `      <Arguments>${escapeXml(definition.arguments)}</Arguments>`,
    `      <WorkingDirectory>${escapeXml(definition.workingDirectory)}</WorkingDirectory>`,
    '    </Exec>',
    '  </Actions>',
    '</Task>',
  ]
  return `${lines.join('\n')}\n`
}

/**
 * schtasks /Query /XML 依调用上下文可能是 UTF-16LE（带 BOM，桌面/PS）或 UTF-8（管道/重定向），
 * 按 BOM 自适应解码并去掉 BOM；缺省按 UTF-8，避免把 ASCII XML 当 UTF-16 解成乱码。
 */
export function decodeScheduledTaskOutput(buffer: Buffer): string {
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return buffer.subarray(2).toString('utf16le')
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    const swapped = Buffer.from(buffer.subarray(2))
    swapped.swap16()
    return swapped.toString('utf16le')
  }
  return buffer.toString('utf8').replace(/^\uFEFF/, '')
}

function decodeXmlEntities(value: string): string {
  return value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&')
}

function xmlSection(xml: string, tag: string): string | null {
  const pattern = `<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`
  const match = new RegExp(pattern, 'i').exec(xml)
  return match ? match[1] : null
}

function xmlValue(source: string | null, tag: string): string {
  if (source === null) return ''
  const pattern = `<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`
  const match = new RegExp(pattern, 'i').exec(source)
  return match ? decodeXmlEntities(match[1].trim()) : ''
}

function parseXmlBoolean(value: string, fallback: boolean): boolean {
  if (value === '') return fallback
  return value.toLowerCase() === 'true'
}

function intervalMinutesFromXml(value: string): number {
  const match = /PT(?:(\d+)H)?(?:(\d+)M)?/i.exec(value)
  if (!match) return 0
  const hours = Number.parseInt(match[1] ?? '0', 10)
  const minutes = Number.parseInt(match[2] ?? '0', 10)
  return hours * 60 + minutes
}

function definitionRunLevel(value: string): string {
  const lower = value.toLowerCase()
  if (lower === 'leastprivilege') return 'Limited'
  if (lower === 'highestavailable') return 'Highest'
  return value
}

function definitionLogonType(value: string): string {
  const lower = value.toLowerCase()
  if (lower === 'interactivetoken') return 'Interactive'
  if (lower === 'password') return 'Password'
  if (lower === 's4u') return 'S4U'
  if (lower === 'serviceaccount') return 'ServiceAccount'
  return value
}

/**
 * 轻量解析 schtasks /Query /XML 输出（不引入 XML 依赖）。
 * 无有效 Task 根（含任务不存在、退出码非零、乱码）时返回 null，判为 Absent。
 * Settings 的 Enabled 缺省按 true；LogonTrigger 内的 Enabled 不参与判断。
 */
export function parseWindowsTaskXml(
  xml: string,
): { enabled: boolean; definition: WindowsRegisteredTaskDefinition } | null {
  if (!/<Task(?:\s[^>]*)?>/i.test(xml)) return null
  const settings = xmlSection(xml, 'Settings')
  const idleSettings = xmlSection(xml, 'IdleSettings')
  const principal = xmlSection(xml, 'Principals')
  const logonTrigger = xmlSection(xml, 'LogonTrigger')
  const timeTrigger = xmlSection(xml, 'TimeTrigger')
  const exec = xmlSection(xml, 'Exec')
  const restart = xmlSection(xml, 'RestartOnFailure')
  const repetition = xmlSection(timeTrigger ?? '', 'Repetition')
  return {
    enabled: parseXmlBoolean(xmlValue(settings, 'Enabled'), true),
    definition: {
      taskName: xmlValue(xml, 'URI').replace(/^\\/, ''),
      desktopExecutablePath: xmlValue(exec, 'Command'),
      arguments: xmlValue(exec, 'Arguments'),
      workingDirectory: xmlValue(exec, 'WorkingDirectory'),
      runLevel: definitionRunLevel(xmlValue(principal, 'RunLevel')),
      stopOnIdleEnd: parseXmlBoolean(xmlValue(idleSettings, 'StopOnIdleEnd'), true),
      logonType: definitionLogonType(xmlValue(principal, 'LogonType')),
      triggerAtLogon: logonTrigger !== null,
      startWhenAvailable: parseXmlBoolean(xmlValue(settings, 'StartWhenAvailable'), false),
      allowStartIfOnBatteries: !parseXmlBoolean(
        xmlValue(settings, 'DisallowStartIfOnBatteries'),
        true,
      ),
      dontStopIfGoingOnBatteries: !parseXmlBoolean(
        xmlValue(settings, 'StopIfGoingOnBatteries'),
        true,
      ),
      executionTimeLimitZero: xmlValue(settings, 'ExecutionTimeLimit').toUpperCase() === 'PT0S',
      restartCount: Number.parseInt(xmlValue(restart, 'Count'), 10) || 0,
      restartIntervalMinutes: intervalMinutesFromXml(xmlValue(restart, 'Interval')),
      repetitionIntervalMinutes:
        repetition === null ? 0 : intervalMinutesFromXml(xmlValue(repetition, 'Interval')),
      description: xmlValue(xml, 'Description'),
      userId: xmlValue(principal, 'UserId'),
      triggerUserId: xmlValue(logonTrigger, 'UserId'),
    },
  }
}

/**
 * 通过 schtasks /Query /TN <n> /XML 读取任务：退出码非零且无有效 XML 一律判 Absent，
 * 不依赖本地化错误串。
 */
export async function readWindowsScheduledTask(
  runCommand: WindowsCommandRunner,
  taskName: string,
): Promise<WindowsScheduledTask> {
  let output = ''
  try {
    const result = await runCommand(['schtasks', '/Query', '/TN', taskName, '/XML'])
    output = decodeScheduledTaskOutput(result.stdout)
  } catch {
    return { exists: false, enabled: false, definition: null }
  }
  const parsed = parseWindowsTaskXml(output)
  if (parsed === null) return { exists: false, enabled: false, definition: null }
  return { exists: true, enabled: parsed.enabled, definition: parsed.definition }
}

/** 读当前任务定义（inspect 用；只读，不写设置）。 */
export async function readWindowsTaskDefinition(taskName: string): Promise<WindowsScheduledTask> {
  return readWindowsScheduledTask(defaultCommandRunner(), taskName)
}

function asciiLowercase(value: string): string {
  return value.replace(/[A-Z]/g, (character) => character.toLowerCase())
}

function normalizeWindowsPath(value: string): string {
  return asciiLowercase(value.replaceAll('/', '\\'))
}

function taskUserMatches(currentUser: string, actual: string): boolean {
  if (!actual) return false
  const strip = (value: string): string => {
    const separator = value.lastIndexOf('\\')
    return asciiLowercase(separator >= 0 ? value.slice(separator + 1) : value)
  }
  return currentUser.length > 0 && strip(actual) === strip(currentUser)
}

/**
 * 按需重注册判据：覆盖 XML 发出的全部字段，语义与 Rust same_task_definition 一致。
 * userId/triggerUserId 由生成器动态写入，故与当前进程用户比较。
 */
export function sameWindowsTaskDefinition(
  expected: WindowsTaskDefinition,
  current: WindowsRegisteredTaskDefinition,
  currentUser: string,
): boolean {
  return (
    normalizeWindowsPath(expected.desktopExecutablePath) ===
      normalizeWindowsPath(current.desktopExecutablePath) &&
    expected.arguments === current.arguments &&
    normalizeWindowsPath(expected.workingDirectory) ===
      normalizeWindowsPath(current.workingDirectory) &&
    asciiLowercase(expected.runLevel) === asciiLowercase(current.runLevel) &&
    expected.stopOnIdleEnd === current.stopOnIdleEnd &&
    asciiLowercase(expected.logonType) === asciiLowercase(current.logonType) &&
    expected.triggerAtLogon === current.triggerAtLogon &&
    expected.startWhenAvailable === current.startWhenAvailable &&
    expected.allowStartIfOnBatteries === current.allowStartIfOnBatteries &&
    expected.dontStopIfGoingOnBatteries === current.dontStopIfGoingOnBatteries &&
    expected.executionTimeLimitZero === current.executionTimeLimitZero &&
    expected.restartCount === current.restartCount &&
    expected.restartIntervalMinutes === current.restartIntervalMinutes &&
    expected.repetitionIntervalMinutes === current.repetitionIntervalMinutes &&
    expected.description === current.description &&
    taskUserMatches(currentUser, current.userId) &&
    taskUserMatches(currentUser, current.triggerUserId)
  )
}

/** 默认命令执行器：spawn argv，stdout 保留 Buffer（供 UTF-16LE 解码）。 */
function defaultCommandRunner(): WindowsCommandRunner {
  return (argv) =>
    new Promise((resolve, reject) => {
      const [command, ...args] = argv
      const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      const stdout: Buffer[] = []
      const stderr: Buffer[] = []
      child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk))
      child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk))
      child.once('error', reject)
      child.once('close', (exitCode) =>
        resolve({
          exitCode,
          stdout: Buffer.concat(stdout),
          stderr: Buffer.concat(stderr).toString('utf8'),
        }),
      )
    })
}

/** 把 Task XML 写成 UTF-16LE（带 BOM）临时文件，schtasks /Create /XML 依赖此编码。 */
/**
 * 删除临时文件：Windows 上守护子进程可能继承句柄导致删除失败，
 * 此时把路径写到 stderr（可观测），不静默吞掉。
 */
async function removeTempFile(path: string): Promise<void> {
  try {
    await rm(path, { force: true })
  } catch (error) {
    process.stderr.write(
      `[daemon] 临时任务定义未能删除，可手动清理：${path}（${error instanceof Error ? error.message : String(error)}）\n`,
    )
  }
}

function describeOperationError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function writeTaskXmlFileDefault(xml: string): Promise<string> {
  const path = join(tmpdir(), `beecodeai-task-${randomUUID()}.xml`)
  await writeFile(path, Buffer.from(`\uFEFF${xml}`, 'utf16le'))
  return path
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

/**
 * daemon logs -f 的本地 tail：先输出现有末尾 N 行，再轮询文件增量写到 stdout。
 * 不调用 PowerShell；进程按 Ctrl-C 退出。
 */
function defaultFollowLogFile(): (path: string, lineCount: number) => Promise<void> {
  return async (path, lineCount) => {
    let position = 0
    let printedTail = false
    for (;;) {
      let size: number | null = null
      try {
        const info = await stat(path)
        size = info.size
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      if (size === null) {
        await delay(250)
        continue
      }
      if (!printedTail) {
        const text = await readFile(path, 'utf8')
        const linesList = text.split(/\r?\n/)
        if (linesList.at(-1) === '') linesList.pop()
        const tail = linesList.slice(-lineCount)
        if (tail.length > 0) process.stdout.write(`${tail.join('\n')}\n`)
        position = size
        printedTail = true
      } else {
        if (size < position) position = 0
        if (size > position) {
          const handle = await open(path, 'r')
          try {
            const length = size - position
            const buffer = Buffer.alloc(length)
            await handle.read(buffer, 0, length, position)
            position = size
            process.stdout.write(buffer)
          } finally {
            await handle.close()
          }
        }
      }
      await delay(250)
    }
  }
}

/**
 * 解析 Windows 桌面端二进制：显式 --desktop-executable → BEECODEAI_DESKTOP_BINARY →
 * Velopack current（%LOCALAPPDATA%\BeeCodeAI-Desktop-<代号>\current\beecodeai-desktop.exe）
 * → 旧同目录 beecodeai-desktop.exe；都取不到明确失败，不注册坏任务（父提案 §5.5）。
 */
export function resolveWindowsDesktopExecutable(input: {
  explicit?: string
  envValue?: string
  deployment: string
  installRoot: string
  localAppData?: string
  exists?: (path: string) => boolean
}): string {
  const explicit = input.explicit?.trim()
  if (explicit) return resolve(explicit)
  const envValue = input.envValue?.trim()
  if (envValue) return resolve(envValue)
  const exists = input.exists ?? existsSync
  const localAppData = input.localAppData?.trim()
  const velopack = localAppData
    ? join(
        localAppData,
        `BeeCodeAI-Desktop-${input.deployment}`,
        'current',
        'beecodeai-desktop.exe',
      )
    : null
  if (velopack && exists(velopack)) return velopack
  const legacy = join(input.installRoot, 'beecodeai-desktop.exe')
  if (exists(legacy)) return legacy
  throw operationFailed(
    `无法解析 Windows 桌面端二进制：已尝试 --desktop-executable、BEECODEAI_DESKTOP_BINARY、${velopack ?? '<LOCALAPPDATA 未设置>'}、${legacy}；请显式传入 --desktop-executable`,
  )
}

export interface WindowsDaemonServiceOptions {
  desktopExecutable?: string
  env?: NodeJS.ProcessEnv
  exists?: (path: string) => boolean
}

export function createWindowsDaemonService(
  installRoot: string,
  home: string,
  deployment: string,
  fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response> = fetch,
  options: WindowsDaemonServiceOptions = {},
): WindowsDaemonService {
  const root = installRoot
  const executablePath = join(root, 'beecodeai.exe')
  const env = options.env ?? process.env
  const desktopExecutablePath = resolveWindowsDesktopExecutable({
    explicit: options.desktopExecutable,
    envValue: env.BEECODEAI_DESKTOP_BINARY,
    deployment,
    installRoot: root,
    localAppData: env.LOCALAPPDATA,
    exists: options.exists,
  })
  const logPath = join(root, 'logs', 'daemon.log')
  const taskName = windowsTaskName(deployment)
  const settingsPath = windowsDesktopSettingsPath(join(home, `.beecodeai-${deployment}`))
  const runCommand = defaultCommandRunner()
  const probePublishedStatus = async (): Promise<Record<string, unknown> | null> =>
    (await probeDaemonStatus({ deployment, home, fetchImpl }))?.body ?? null
  return new WindowsDaemonService({
    executablePath,
    desktopExecutablePath,
    workingDirectory: root,
    logPath,
    taskName,
    deployment,
    runCommand,
    readTask: () => readWindowsScheduledTask(runCommand, taskName),
    readRunAsAdmin: async () => {
      const settings = await readWindowsDesktopSettings(settingsPath)
      return typeof settings?.runAsAdmin === 'boolean' ? settings.runAsAdmin : null
    },
    writeRunAsAdmin: async (value) => {
      await writeWindowsRunAsAdmin(settingsPath, value)
    },
    readHealth: async () => (await probePublishedStatus()) !== null,
    readLocalStatus: async (explicitPort?: number) => {
      const published =
        explicitPort === undefined ? readDeploymentRuntimeState(deployment, home) : null
      const port = explicitPort ?? published?.port
      if (port === undefined) {
        return { ...EMPTY_LOCAL_STATUS, portError: '运行端口未发布（daemon.runtime.json 不存在）' }
      }
      try {
        const response = await fetchImpl(`http://127.0.0.1:${port}/api/daemon/status`, {
          signal: AbortSignal.timeout(1500),
        })
        if (!response.ok) {
          return { ...EMPTY_LOCAL_STATUS, port, httpStatus: response.status }
        }
        const body = (await response.json()) as Record<string, unknown>
        if (published && body.instanceId !== published.instanceId) {
          return { ...EMPTY_LOCAL_STATUS, port, portError: '运行端口已过期（instanceId 不匹配）' }
        }
        return { ...EMPTY_LOCAL_STATUS, body, port }
      } catch (error) {
        return {
          ...EMPTY_LOCAL_STATUS,
          port,
          httpError: error instanceof Error ? error.message : String(error),
        }
      }
    },
    readRuntimeState: () => readDeploymentRuntimeState(deployment, home),
    writeTaskXmlFile: writeTaskXmlFileDefault,
    followLogFile: defaultFollowLogFile(),
    writeDeploymentMarker: async () => {
      await writeFile(join(root, 'deployment'), deployment, 'utf8')
    },
    removeDeploymentMarker: async () => {
      await rm(join(root, 'deployment'), { force: true })
    },
  })
}

export class WindowsDaemonService {
  constructor(private readonly dependencies: WindowsDaemonServiceDependencies) {}

  async install(
    options: { start?: boolean; waitForHealth?: boolean; enable?: boolean } = {},
  ): Promise<WindowsDaemonServiceResult> {
    await mkdir(this.dependencies.workingDirectory, { recursive: true })
    const task = await this.dependencies.readTask()
    const setting = (await this.dependencies.readRunAsAdmin?.()) ?? null
    const runAsAdmin = setting ?? task.definition?.runLevel.toLowerCase() === 'highest'
    // 迁移只写正向事实 true：缺设置 + 任务读不到时无法区分“没任务”和“读取失败”，
    // 写 false 会把一次瞬时失败永久固化成 Limited，静默降级已有 Highest 任务。
    if (setting === null && runAsAdmin && this.dependencies.writeRunAsAdmin) {
      await this.dependencies.writeRunAsAdmin(true)
    }
    const taskOptions: WindowsTaskScriptOptions = {
      executablePath: this.dependencies.executablePath,
      desktopExecutablePath: this.dependencies.desktopExecutablePath,
      workingDirectory: this.dependencies.workingDirectory,
      logPath: this.dependencies.logPath,
      taskName: this.dependencies.taskName,
      runLevel: runAsAdmin ? 'Highest' : 'Limited',
    }
    const definitionMatches =
      task.exists &&
      task.definition !== null &&
      sameWindowsTaskDefinition(
        windowsTaskDefinition(taskOptions),
        task.definition,
        process.env.USERNAME ?? '',
      )
    const taskRegistered = !task.exists || !definitionMatches
    if (taskRegistered) {
      // 先停再注册，避免对 Running task 强制写任务定义。
      if (task.exists) await this.stop()
      await this.registerTask(taskOptions, task.exists)
    }
    if (this.dependencies.writeDeploymentMarker) {
      await this.dependencies.writeDeploymentMarker()
    }
    if (options.start === false) {
      await this.stopIfInstalled()
      if (options.enable) {
        // 安装不启动，但有有效配置时保持任务启用：下一次登录 / 桌面端 daemon start 会拉起。
        await this.enableTask()
        return { service: this.dependencies.taskName, active: false, taskRegistered }
      }
      return { ...(await this.disable()), taskRegistered }
    }
    const result = await this.restart()
    if (options.waitForHealth !== false) await this.waitForHealth()
    return { ...result, taskRegistered }
  }

  /** 等待本机 daemon 健康（进程起来后仍可能短暂不可用）。 */
  async waitForHealth(timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (await this.dependencies.readHealth()) return
      if (Date.now() >= deadline) break
      await delay(250)
    }
    throw operationFailed(
      `Windows daemon did not become healthy within ${Math.round(timeoutMs / 1000)} seconds`,
    )
  }

  async start(): Promise<WindowsDaemonServiceResult> {
    const result = await this.startTask()
    // schtasks /Run 只代表任务已提交；等本机健康且完成 Server 注册才算真正启动。
    await this.waitForReady()
    return result
  }

  /** 等待本机健康与 Server 注册收敛；与 macOS start 的语义一致。 */
  async waitForReady(timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const local = this.dependencies.readLocalStatus
        ? await this.dependencies.readLocalStatus()
        : null
      const health = local ? local.body !== null : await this.dependencies.readHealth()
      const registered = local
        ? local.body !== null && registerStateFrom(local.body) === 'registered'
        : this.dependencies.readRegistered
          ? await this.dependencies.readRegistered()
          : health
      if (health && registered) return
      if (Date.now() >= deadline) break
      await delay(250)
    }
    throw operationFailed(
      `Windows daemon did not become healthy and registered within ${Math.round(timeoutMs / 1000)} seconds`,
    )
  }

  async stop(): Promise<WindowsDaemonServiceResult> {
    // schtasks /End 对未运行任务返回非零，忽略；随后用 runtime pid 兜底 taskkill。
    await this.runBestEffort(['schtasks', '/End', '/TN', this.dependencies.taskName])
    // 禁用任务必须放在下面健康检查循环之前：循环的成功路径直接 return，写在后面只有超时才走得到。
    // 不禁用的话，周期触发会在停止后 1 分钟内把它拉回来，停止就不再是停止。
    // 任务可能不存在（未安装 / 刚 uninstall）：只有存在才禁用，不存在就静默跳过，
    // 否则在没装过的机器上 daemon stop 会直接报错。禁用失败则要暴露，不能留下一个还会被拉起的任务。
    const task = await this.dependencies.readTask()
    if (task.exists) await this.disable()
    await this.killRuntimeProcess()
    // 之后只等本地 HTTP 不可达（不再触发计划任务/进程扫描）。
    for (let attempt = 0; attempt < 20; attempt += 1) {
      if (!(await this.dependencies.readHealth())) {
        return { service: this.dependencies.taskName, active: false }
      }
      await delay(100)
    }
    throw operationFailed('Windows daemon did not stop within 10 seconds')
  }

  async disable(): Promise<WindowsDaemonServiceResult> {
    await this.runOrFail(
      ['schtasks', '/Change', '/TN', this.dependencies.taskName, '/DISABLE'],
      'schtasks /Change /DISABLE failed',
    )
    return { service: this.dependencies.taskName, active: false }
  }

  async restart(): Promise<WindowsDaemonServiceResult> {
    await this.stopIfInstalled()
    return this.startTask()
  }

  async uninstall(): Promise<WindowsDaemonServiceResult> {
    await this.stopIfInstalled()
    // 幂等：任务本就不存在时，卸载应当成功，而不是让 schtasks /Delete 的非零退出码失败。
    const existing = await this.dependencies.readTask()
    if (existing.exists) {
      await this.runOrFail(
        ['schtasks', '/Delete', '/TN', this.dependencies.taskName, '/F'],
        'schtasks /Delete failed',
      )
      // Delete 通常同步生效；任务态只在 Scheduler 滞后时才重试。
      let task = await this.dependencies.readTask()
      for (let attempt = 0; attempt < 20 && task.exists; attempt += 1) {
        await delay(100)
        task = await this.dependencies.readTask()
      }
      if (task.exists) {
        throw operationFailed('Windows daemon task did not unregister within 2 seconds')
      }
    }
    // 清掉本机服务端的局域网共享规则：桌面 App 被卸载后规则不能继续开着端口。
    await this.removeSharingRules()
    // 兜底进程清理：只按 runtime 文件的 pid 杀，不做安装目录进程枚举。
    await this.killRuntimeProcess()
    if (this.dependencies.removeDeploymentMarker) {
      await this.dependencies.removeDeploymentMarker()
    }
    return { service: this.dependencies.taskName, active: false }
  }

  /**
   * 卸载时清掉局域网共享规则（portproxy + 防火墙）。
   *
   * 侧车按部署隔离（sharing-<部署>.json），只读本部署那一份：同机另一个部署的共享不能被带走。
   * 侧车丢了也要清：按防火墙规则名 BeeCodeAI-<部署>-<端口> 找回实际端口。
   * 删规则失败留痕并保留侧车/选择文件，便于重试或手工清理。
   */
  async removeSharingRules(): Promise<void> {
    const appData = process.env.LOCALAPPDATA
    if (!appData) return
    const deployment = this.dependencies.deployment
    const recordPath = join(appData, 'BeeCodeAI', `sharing-${deployment}.json`)
    const choicePath = join(appData, 'BeeCodeAI', `sharing-port-${deployment}.json`)
    // 走注入的 runCommand：和 schtasks 同一套执行与测试替身，不再单独 spawn 一条路径。
    const run = async (
      args: string[],
    ): Promise<{ ok: boolean; stdout: string; detail: string }> => {
      try {
        const result = await this.dependencies.runCommand(['netsh', ...args])
        return {
          ok: result.exitCode === 0,
          stdout: result.stdout.toString('utf8'),
          detail:
            result.exitCode === 0
              ? 'ok'
              : `exit ${String(result.exitCode)} ${result.stderr}`.trim(),
        }
      } catch (error) {
        return {
          ok: false,
          stdout: '',
          detail: error instanceof Error ? error.message : String(error),
        }
      }
    }
    const ports = new Set<number>()
    try {
      const record = JSON.parse(await readFile(recordPath, 'utf8')) as {
        deployment?: unknown
        port?: unknown
      }
      // 文件名与内容必须是同一个代号；不一致按未知来源忽略，不按猜出来的代号删规则。
      if (record.deployment === deployment) {
        const port = Number(record.port ?? 0)
        if (Number.isInteger(port) && port > 0 && port <= 65535) ports.add(port)
      }
    } catch {
      // 侧车不在：下面按防火墙规则名找回端口。
    }
    // 规则名带部署代号和端口，是本部署唯一带名字的规则身份。
    const listing = await run(['advfirewall', 'firewall', 'show', 'rule', 'name=all'])
    if (listing.ok) {
      for (const port of parseSharingRulePorts(listing.stdout, deployment)) ports.add(port)
    } else {
      console.error(
        `[daemon uninstall] 读不到防火墙规则，无法按规则名找回端口（${listing.detail}）。`,
      )
    }
    const failures: string[] = []
    for (const port of ports) {
      const rule = await run([
        'advfirewall',
        'firewall',
        'delete',
        'rule',
        `name=BeeCodeAI-${deployment}-${port}`,
      ])
      const proxy = await run([
        'interface',
        'portproxy',
        'delete',
        'v4tov4',
        'listenaddress=0.0.0.0',
        `listenport=${port}`,
      ])
      for (const result of [rule, proxy]) {
        if (!result.ok) failures.push(result.detail)
      }
    }
    if (failures.length > 0) {
      const commands = [...ports]
        .map(
          (port) =>
            `netsh advfirewall firewall delete rule name=BeeCodeAI-${deployment}-${port} ; ` +
            `netsh interface portproxy delete v4tov4 listenaddress=0.0.0.0 listenport=${port}`,
        )
        .join(' ； ')
      console.error(
        `[daemon uninstall] 局域网共享规则没有清干净（${failures.join(', ')}）。` +
          (commands.length > 0 ? `请用管理员执行：${commands}` : ''),
      )
      return
    }
    // 清干净（或本来就没有规则）才删两个记录文件。
    await rm(recordPath, { force: true }).catch(() => undefined)
    await rm(choicePath, { force: true }).catch(() => undefined)
  }
  async status(options: { explicitPort?: number } = {}): Promise<WindowsDaemonServiceStatus> {
    const task = await this.dependencies.readTask()
    const localStatus = this.dependencies.readLocalStatus
      ? await this.dependencies.readLocalStatus(options.explicitPort)
      : EMPTY_LOCAL_STATUS
    const health = this.dependencies.readLocalStatus
      ? localStatus.body !== null
      : await this.dependencies.readHealth()
    const registered = this.dependencies.readLocalStatus
      ? registerStateFrom(localStatus.body) === 'registered'
      : this.dependencies.readRegistered
        ? await this.dependencies.readRegistered()
        : false
    // Running 只由本地 HTTP 健康决定；Disabled/Absent 优先，不解析 schtasks 本地化状态文本。
    const taskState: WindowsTaskState = !task.exists
      ? 'Absent'
      : !task.enabled
        ? 'Disabled'
        : health
          ? 'Running'
          : 'Ready'
    return {
      service: this.dependencies.taskName,
      active: taskState === 'Running' && health && registered,
      mode: 'scheduled-task',
      enabled: task.exists && task.enabled,
      taskState,
      health,
      registered,
      localStatus,
    }
  }

  async logs(lines = '50', follow = false): Promise<string> {
    const parsedLines = Number.parseInt(lines, 10)
    const lineCount = Number.isSafeInteger(parsedLines) && parsedLines > 0 ? parsedLines : 50
    if (follow) {
      if (!this.dependencies.followLogFile) {
        throw operationFailed('Windows log follow is unavailable in this service backend')
      }
      await this.dependencies.followLogFile(this.dependencies.logPath, lineCount)
      return ''
    }
    let text: string
    try {
      text = await readFile(this.dependencies.logPath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
      throw error
    }
    const linesList = text.split(/\r?\n/)
    if (linesList.at(-1) === '') linesList.pop()
    const tail = linesList.slice(-lineCount)
    if (tail.length === 0) return ''
    return `${tail.join('\n')}\n`
  }

  private async stopIfInstalled(): Promise<void> {
    const task = await this.dependencies.readTask()
    if (task.exists) await this.stop()
  }

  /**
   * 启用计划任务，并清掉 .quit 退出标记。
   *
   * 为什么顺带清 .quit：启用任务等于“要它跑”，历史退出标记不该把它挡住。host 一起来
   * 看到 .quit 就立即退出，若不清就会变成“任务已启用 + 标记还在”——配上每分钟的周期
   * 触发，就是每分钟起一个立刻退出的 host，永久空转。
   *
   * 清理点有两处，找的时候别只看一处：
   *   1. CLI 侧只在这里（enableTask）；
   *   2. 客户端手动打开、非隐藏启动时（desktop 侧 manual_open_clears_quit_marker）。
   * 新增调用点前请确认语义同样是“要它跑”，否则会把用户的退出标记意外删掉。
   */
  private async enableTask(): Promise<void> {
    await rm(join(this.dependencies.workingDirectory, '.quit'), { force: true })
    await this.runOrFail(
      ['schtasks', '/Change', '/TN', this.dependencies.taskName, '/ENABLE'],
      'schtasks /Change /ENABLE failed',
    )
  }

  private async startTask(): Promise<WindowsDaemonServiceResult> {
    await this.enableTask()
    await this.runOrFail(
      ['schtasks', '/Run', '/TN', this.dependencies.taskName],
      'schtasks /Run failed',
    )
    return { service: this.dependencies.taskName, active: true }
  }

  /**
   * 生成 XML、写临时文件、schtasks /Create 后清理临时文件。
   *
   * `schtasks /Create /F` 覆盖已存在任务需要覆盖权限，而 Windows 只允许创建该任务的
   * logon session 修改它：跨会话（例如 SSH/CI 静默安装后用桌面 GUI 保存配置）会返回
   * 本地化的“拒绝访问”，原始 stderr 无上下文、用户无从下手。任务已存在时补上任务名与
   * 处置方式，让错误可操作。
   */
  private async registerTask(
    options: WindowsTaskScriptOptions,
    taskExisted: boolean,
  ): Promise<void> {
    const taskName = this.dependencies.taskName
    const xml = generateWindowsTaskXml(options)
    const writeTaskXml = this.dependencies.writeTaskXmlFile ?? writeTaskXmlFileDefault
    const path = await writeTaskXml(xml)
    // Windows 只允许创建该任务的 logon session 修改它：任务已存在时 /Create /F 会被拒绝。
    // 先导出旧定义 → 删除 → 重建；重建失败按旧定义回滚，回滚也失败则明确告知需要重装。
    let backupPath: string | null = null
    if (taskExisted) {
      try {
        backupPath = await this.exportTaskXml(taskName, writeTaskXml)
      } catch (error) {
        await removeTempFile(path)
        throw error
      }
    }
    // 已存在任务时先 /Delete 再 /Create，所以这里失败只可能是「删除后重建失败」，
    // 不能再提示「任务已存在，请先 /Delete」。
    const failureMessage =
      options.runLevel === 'Highest'
        ? '创建管理员计划任务需要管理员权限；请在控制面打开「以管理员权限运行」重试，或以管理员身份重新运行安装'
        : taskExisted
          ? `创建计划任务失败：已删除旧任务后无法重建“${taskName}”`
          : 'schtasks /Create failed'
    try {
      if (taskExisted) {
        await this.runOrFail(
          ['schtasks', '/Delete', '/TN', taskName, '/F'],
          `schtasks /Delete failed：无法删除已存在的计划任务“${taskName}”，请以管理员身份或在该任务所属会话重试`,
        )
      }
      try {
        await this.runOrFail(
          ['schtasks', '/Create', '/TN', taskName, '/XML', path, '/F'],
          failureMessage,
        )
      } catch (createError) {
        if (backupPath === null) throw createError
        const original = describeOperationError(createError)
        let restored = false
        try {
          await this.runOrFail(
            ['schtasks', '/Create', '/TN', taskName, '/XML', backupPath, '/F'],
            'schtasks /Create rollback failed',
          )
          restored = true
        } catch {
          restored = false
        }
        throw operationFailed(
          restored
            ? `${original}；已回滚到原来的任务定义`
            : `${original}；旧任务定义已被删除且回滚失败，需要重新安装`,
        )
      }
    } finally {
      await removeTempFile(path)
      if (backupPath !== null) await removeTempFile(backupPath)
    }
  }

  /** 导出已存在任务的完整 XML（备份用）：/Query /XML 的字节能被 decodeScheduledTaskOutput 正确解码。 */
  private async exportTaskXml(
    taskName: string,
    writeTaskXml: (xml: string) => Promise<string>,
  ): Promise<string> {
    const result = await this.dependencies.runCommand([
      'schtasks',
      '/Query',
      '/TN',
      taskName,
      '/XML',
    ])
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim()
      throw operationFailed(
        detail
          ? `schtasks /Query failed：导出已存在任务定义失败: ${detail}`
          : 'schtasks /Query failed：导出已存在任务定义失败',
      )
    }
    const xml = decodeScheduledTaskOutput(result.stdout)
    if (xml.trim().length === 0) {
      throw operationFailed('schtasks /Query failed：已存在任务的定义为空')
    }
    return writeTaskXml(xml)
  }

  /** 按 runtime 文件的 pid 杀进程树；缺失/失败都不抛错。 */
  private async killRuntimeProcess(): Promise<void> {
    const pid = this.dependencies.readRuntimeState()?.pid
    if (!pid || !Number.isSafeInteger(pid) || pid <= 0) return
    await this.runBestEffort(['taskkill', '/PID', String(pid), '/T', '/F'])
  }

  private async runOrFail(argv: string[], failureMessage: string): Promise<void> {
    const result = await this.dependencies.runCommand(argv)
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim()
      throw operationFailed(detail ? `${failureMessage}: ${detail}` : failureMessage)
    }
  }

  private async runBestEffort(argv: string[]): Promise<void> {
    try {
      await this.dependencies.runCommand(argv)
    } catch {
      // best-effort：spawn/退出码失败都不影响调用方结果。
    }
  }
}
