export interface LaunchDaemonRuntime {
  label: string
  cwd: string
  home: string
  executablePath: string
  user: string
  group: string
  stdoutPath: string
  stderrPath: string
  environment: Record<string, string>
}

export function generateLaunchDaemonPlist(runtime: LaunchDaemonRuntime): string {
  const values = [
    runtime.label,
    runtime.cwd,
    runtime.home,
    runtime.executablePath,
    runtime.user,
    runtime.group,
    runtime.stdoutPath,
    runtime.stderrPath,
    ...Object.entries(runtime.environment).flat(),
  ]
  for (const value of values) {
    if (
      [...value].some(
        (character) => character.charCodeAt(0) < 0x20 || character.charCodeAt(0) === 0x7f,
      )
    ) {
      throw new Error('LaunchDaemon values cannot contain control characters')
    }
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
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${xml(runtime.label)}</string>
\t<key>ProgramArguments</key>
\t<array>
\t\t<string>${xml(runtime.executablePath)}</string>
\t\t<string>daemon</string>
\t\t<string>run</string>
\t</array>
\t<key>WorkingDirectory</key>
\t<string>${xml(runtime.cwd)}</string>
\t<key>UserName</key>
\t<string>${xml(runtime.user)}</string>
\t<key>GroupName</key>
\t<string>${xml(runtime.group)}</string>
\t<key>EnvironmentVariables</key>
\t<dict>
${environment}
\t</dict>
\t<key>RunAtLoad</key>
\t<true/>
\t<key>KeepAlive</key>
\t<true/>
\t<key>StandardOutPath</key>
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
