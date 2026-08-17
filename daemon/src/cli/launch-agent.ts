export interface LaunchAgentRuntime {
  label: string
  cwd: string
  home: string
  executablePath: string
  stdoutPath: string
  stderrPath: string
  environment: Record<string, string>
}

export function generateLaunchAgentPlist(runtime: LaunchAgentRuntime): string {
  const values = [
    runtime.label,
    runtime.cwd,
    runtime.home,
    runtime.executablePath,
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
      throw new Error('LaunchAgent values cannot contain control characters')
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
\t<key>EnvironmentVariables</key>
\t<dict>
${environment}
\t</dict>
\t<key>RunAtLoad</key>
\t<true/>
\t<key>KeepAlive</key>
\t<true/>
\t<key>ProcessType</key>
\t<string>Interactive</string>
\t<key>StandardOutPath</key>
\t<string>${xml(runtime.stdoutPath)}</string>
\t<key>StandardErrorPath</key>
\t<string>${xml(runtime.stderrPath)}</string>
</dict>
</plist>
`
}

type LaunchctlRunner = (args: string[]) => string

export function bootstrapLaunchAgent(
  runLaunchctl: LaunchctlRunner,
  domain: string,
  plistPath: string,
): void {
  try {
    runLaunchctl(['bootout', domain, plistPath])
  } catch {
    // First install has no loaded label; bootstrap remains the authoritative operation.
  }
  runLaunchctl(['bootstrap', domain, plistPath])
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

export function stopLaunchAgent(
  runLaunchctl: LaunchctlRunner,
  domain: string,
  plistPath: string,
): void {
  runLaunchctl(['bootout', domain, plistPath])
}

export function startLaunchAgent(
  runLaunchctl: LaunchctlRunner,
  domain: string,
  label: string,
  plistPath: string,
): void {
  try {
    runLaunchctl(['kickstart', '-k', `${domain}/${label}`])
  } catch {
    runLaunchctl(['bootstrap', domain, plistPath])
  }
}

export function buildLaunchAgentEnvironment(
  source: NodeJS.ProcessEnv,
  home: string,
  deployEnv: string,
): Record<string, string> {
  return {
    BEECODEAI_ENV: deployEnv,
    BUN_FEATURE_FLAG_NO_ORPHANS: '1',
    ...(source.BEECODEAI_DIR ? { BEECODEAI_DIR: source.BEECODEAI_DIR } : {}),
    HOME: home,
    PATH: '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin',
  }
}
