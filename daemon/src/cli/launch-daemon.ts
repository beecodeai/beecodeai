import { execFileSync } from 'node:child_process'
import { operationFailed } from './runtime'
export interface LaunchDaemonRuntime {
  label: string
  cwd: string
  home: string
  executablePath: string
  user?: string
  group?: string
  stdoutPath: string
  stderrPath: string
  environment: Record<string, string>
  /**
   * 可执行文件之后的参数；缺省 daemon 常驻入口 `['daemon','run']`。
   * host oneshot 传 `['daemon','host','--data-root',<dataRoot>]`。
   */
  programArguments?: string[]
  /**
   * 是否写 `KeepAlive=true`；缺省 true（daemon 常驻）。host 由 StartInterval
   * 周期拉起、跑一次即退出，设 false 不写 KeepAlive。
   */
  keepAlive?: boolean
  /** 秒；设置则写 `StartInterval`（host 由 desktop 的 tick 周期决定）。 */
  startInterval?: number
}

export function generateLaunchDaemonPlist(runtime: LaunchDaemonRuntime): string {
  const values = [
    runtime.label,
    runtime.cwd,
    runtime.home,
    runtime.executablePath,
    ...(runtime.user === undefined ? [] : [runtime.user]),
    ...(runtime.group === undefined ? [] : [runtime.group]),
    runtime.stdoutPath,
    runtime.stderrPath,
    ...(runtime.programArguments ?? []),
    ...Object.entries(runtime.environment).flat(),
  ]
  for (const value of values) {
    if (
      [...value].some(
        (character) => character.charCodeAt(0) < 0x20 || character.charCodeAt(0) === 0x7f,
      )
    ) {
      throw operationFailed('LaunchDaemon values cannot contain control characters')
    }
  }
  if (
    runtime.startInterval !== undefined &&
    (!Number.isSafeInteger(runtime.startInterval) || runtime.startInterval <= 0)
  ) {
    throw operationFailed('LaunchDaemon startInterval must be a positive integer')
  }
  const xml = (value: string) =>
    value
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
  const environment = Object.entries(runtime.environment)
    .map(([key, value]) => `\t\t\t<key>${xml(key)}</key>\n\t\t\t<string>${xml(value)}</string>`)
    .join('\n')
  const programArguments = (runtime.programArguments ?? ['daemon', 'run'])
    .map((argument) => `\t\t<string>${xml(argument)}</string>`)
    .join('\n')
  const identity =
    runtime.user === undefined
      ? ''
      : `\t<key>UserName</key>\n\t<string>${xml(runtime.user)}</string>\n` +
        (runtime.group === undefined
          ? ''
          : `\t<key>GroupName</key>\n\t<string>${xml(runtime.group)}</string>\n`)
  const keepAlive = runtime.keepAlive === false ? '' : '\t<key>KeepAlive</key>\n\t<true/>\n'
  const startInterval =
    runtime.startInterval === undefined
      ? ''
      : `\t<key>StartInterval</key>\n\t<integer>${runtime.startInterval}</integer>\n`
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${xml(runtime.label)}</string>
\t<key>ProgramArguments</key>
\t<array>
\t\t<string>${xml(runtime.executablePath)}</string>
${programArguments}
\t</array>
\t<key>WorkingDirectory</key>
\t<string>${xml(runtime.cwd)}</string>
${identity}\t<key>EnvironmentVariables</key>
\t<dict>
${environment}
\t</dict>
\t<key>RunAtLoad</key>
\t<true/>
${keepAlive}${startInterval}\t<key>StandardOutPath</key>
\t<string>${xml(runtime.stdoutPath)}</string>
\t<key>StandardErrorPath</key>
\t<string>${xml(runtime.stderrPath)}</string>
</dict>
</plist>
`
}

export function ensureMacOSCodeSignature(
  executablePath: string,
  runCodesign: (args: string[]) => string,
): void {
  const verifyArgs = ['--verify', '--verbose=2', executablePath]
  try {
    runCodesign(verifyArgs)
    return
  } catch {
    runCodesign(['--force', '--sign', '-', executablePath])
  }
  runCodesign(verifyArgs)
}

/**
 * codesign 执行器。`--verbose` 的校验结果写在 stderr：成功时是安装噪声
 * （valid on disk / satisfies its Designated Requirement），失败时是排障信息。
 * 因此只捕获、不转发：成功静默，失败时 stderr 随 execFileSync 的异常信息抛出。
 */
export function runCodesign(args: string[]): string {
  return execFileSync('codesign', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

export function buildLaunchDaemonEnvironment(
  source: NodeJS.ProcessEnv,
  home: string,
  deployEnv: string,
  identity: { user: string; shell: string },
  port?: number,
): Record<string, string> {
  return {
    BEECODEAI_ENV: deployEnv,
    ...(port === undefined ? {} : { BEECODEAI_PORT: String(port) }),
    BUN_FEATURE_FLAG_NO_ORPHANS: '1',
    ...(source.BEECODEAI_DIR ? { BEECODEAI_DIR: source.BEECODEAI_DIR } : {}),
    HOME: home,
    USER: identity.user,
    LOGNAME: identity.user,
    SHELL: identity.shell,
    PATH: '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin',
  }
}
