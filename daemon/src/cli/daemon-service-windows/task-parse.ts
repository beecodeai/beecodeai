//! Windows 计划任务 XML 解析、读取与定义比较。
//!
//! 来源：拆分前的 `daemon-service-windows.ts` 第 319–505 行，逐行搬移，未改行为。

import { defaultCommandRunner } from './runtime'
import type {
  WindowsCommandRunner,
  WindowsRegisteredTaskDefinition,
  WindowsScheduledTask,
  WindowsTaskDefinition,
} from './types'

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

export function decodeXmlEntities(value: string): string {
  return value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&')
}

export function xmlSection(xml: string, tag: string): string | null {
  const pattern = `<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`
  const match = new RegExp(pattern, 'i').exec(xml)
  return match ? match[1] : null
}

export function xmlValue(source: string | null, tag: string): string {
  if (source === null) return ''
  const pattern = `<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`
  const match = new RegExp(pattern, 'i').exec(source)
  return match ? decodeXmlEntities(match[1].trim()) : ''
}

export function parseXmlBoolean(value: string, fallback: boolean): boolean {
  if (value === '') return fallback
  return value.toLowerCase() === 'true'
}

export function intervalMinutesFromXml(value: string): number {
  const match = /PT(?:(\d+)H)?(?:(\d+)M)?/i.exec(value)
  if (!match) return 0
  const hours = Number.parseInt(match[1] ?? '0', 10)
  const minutes = Number.parseInt(match[2] ?? '0', 10)
  return hours * 60 + minutes
}

export function definitionRunLevel(value: string): string {
  const lower = value.toLowerCase()
  if (lower === 'leastprivilege') return 'Limited'
  if (lower === 'highestavailable') return 'Highest'
  return value
}

export function definitionLogonType(value: string): string {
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

export function asciiLowercase(value: string): string {
  return value.replace(/[A-Z]/g, (character) => character.toLowerCase())
}

export function normalizeWindowsPath(value: string): string {
  return asciiLowercase(value.replaceAll('/', '\\'))
}

export function taskUserMatches(currentUser: string, actual: string): boolean {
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
