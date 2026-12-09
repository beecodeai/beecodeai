//! Windows 计划任务的定义与 XML 生成。
//!
//! 来源：拆分前的 `daemon-service-windows.ts` 第 16–19、175–198、204–318 行，逐行搬移，未改行为。

import type { WindowsTaskDefinition, WindowsTaskScriptOptions } from './types'

export function windowsTaskName(deployment: string): string {
  return `BeeCodeAI Daemon ${deployment}`
}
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
export function escapeXml(value: string): string {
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

export function xmlRunLevel(runLevel: string): string {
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
