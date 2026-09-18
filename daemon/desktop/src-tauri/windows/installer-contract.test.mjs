import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import assert from 'node:assert/strict'

const script = await readFile(new URL('./installer-transaction.ps1', import.meta.url), 'utf8')
const installer = await readFile(new URL('./installer.nsi', import.meta.url), 'utf8')
const acceptance = await readFile(
  new URL('./release-acceptance-controller.ps1', import.meta.url),
  'utf8',
)

test('stop phase force-stops the exact installed Desktop process tree', () => {
  assert.match(script, /taskkill\.exe"\s+\/PID/)
  assert.match(script, /\/T\s+\/F/)
  assert.match(script, /GetFullPath\(\[string\]\$_.ExecutablePath\) -ieq \$desktopPath/)
})

test('installer owns a program-level inbound allow rule for the random daemon port', () => {
  assert.match(script, /New-NetFirewallRule[\s\S]*Direction Inbound[\s\S]*Protocol TCP[\s\S]*Action Allow/)
  assert.doesNotMatch(script, /LocalPort 9690/)
  assert.match(script, /Get-NetFirewallPortFilter[\s\S]*\| Set-NetFirewallPortFilter -LocalPort Any/)
  assert.doesNotMatch(script, /Set-NetFirewallPortFilter -AssociatedNetFirewallRule/)
  assert.match(script, /Set-NetFirewallRule[\s\S]*-Action Allow/)
  assert.match(script, /Get-NetFirewallApplicationFilter[\s\S]*GetFullPath\(\[string\]\$filter\.Program\)/)
  assert.match(script, /Remove-NetFirewallRule[\s\S]*Get-BeeCodeAiFirewallRules/)
})

test('installer reads the published runtime port instead of a fixed 9690', () => {
  assert.match(script, /daemon\.runtime\.json/)
  assert.match(script, /function Test-DaemonHealth/)
  assert.doesNotMatch(script, /127\.0\.0\.1:9690/)
  assert.match(acceptance, /function Test-DaemonHealth/)
  assert.doesNotMatch(acceptance, /127\.0\.0\.1:9690/)
})

test('silent Setup accepts one opaque install config without opening Desktop', () => {
  assert.match(installer, /StrCpy \$installParameters " \$installParameters"/)
  assert.match(installer, /GetOptions[^\n]+" --config "/)
  assert.match(installer, /-Phase configure[^\n]+-DaemonInstallConfig "\$installConfig"/)
  assert.match(installer, /IfSilent silent_launch interactive_launch/)
  assert.match(script, /'launch-silent' \{\s+Set-DaemonTaskForConfiguration/)
})

test('unconfigured Setup leaves the daemon task disabled while keeping Desktop separate', () => {
  assert.match(script, /function Test-DaemonConfigured/)
  assert.match(script, /if \(Test-Path -LiteralPath \$computerConfig\) \{ throw 'Existing BeeCodeAI daemon configuration is invalid' \}/)
  assert.match(script, /function Set-DaemonTaskForConfiguration[\s\S]*Disable-ScheduledTask/)
  assert.match(
    installer,
    /WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run" "BeeCodeAI \$\{DEPLOYMENT\}"/,
  )
  assert.match(acceptance, /\$expectedConfigured = \[bool\]\$originalConfig\.present/)
  assert.match(acceptance, /Assert-TaskConfigurationState \$expectedConfigured/)
  assert.match(acceptance, /Assert-TaskConfigurationState \$true/)
})

test('installer registers the task through the single daemon inspect definition', () => {
  const start = script.indexOf('function Register-TaskIfMissing')
  const end = script.indexOf('function Test-DaemonConfigured')
  assert.ok(start >= 0 && end > start)
  const body = script.slice(start, end)
  assert.match(body, /daemon inspect --data-root/)
  assert.match(body, /service\.content/)
  assert.doesNotMatch(body, /New-ScheduledTaskAction/)
  assert.doesNotMatch(body, /Register-ScheduledTask -TaskName \$TaskName -Action/)
})

test('rollback restores the daemon config file together with the installed binaries', () => {
  assert.match(script, /\$dataRoot = Join-Path \$env:USERPROFILE "\.beecodeai-\$Deployment"/)
  assert.match(script, /\$computerConfig = Join-Path \$dataRoot 'daemon-config\.json'/)
  assert.doesNotMatch(script, /\.beecodeai-v6/)
  assert.match(script, /daemon-config-present\.txt/)
  assert.match(script, /Copy-Item -LiteralPath \$computerConfigState -Destination \$computerConfig -Force/)
  assert.match(script, /Remove-Item -LiteralPath \$computerConfig -Force/)
})

test('acceptance controller detects a missing task without localized error text', () => {
  const start = acceptance.indexOf('function Get-TaskOrNull')
  const end = acceptance.indexOf('function Get-DesktopUiRunning')
  assert.ok(start >= 0 && end > start)
  const body = acceptance.slice(start, end)
  assert.match(body, /Get-ScheduledTask -TaskName \$TaskName -ErrorAction SilentlyContinue/)
  assert.doesNotMatch(body, /Exception\.Message/)
})

test('transaction derives deployment identity and rejects cross-deployment overwrite', () => {
  assert.match(script, /\[Parameter\(Mandatory = \$true\)\]\[string\]\$Deployment,/)
  assert.match(script, /\$TaskName = "BeeCodeAI Daemon \$Deployment"/)
  assert.match(script, /\$dataRoot = Join-Path \$env:USERPROFILE "\.beecodeai-\$Deployment"/)
  assert.match(script, /\$env:BEECODEAI_ENV = \$Deployment/)
  assert.match(script, /--deployment \$Deployment/)
  assert.match(script, /Set-Content -LiteralPath \$deploymentMarker -Value \$Deployment -Encoding ASCII -NoNewline/)
  const snapshotStart = script.indexOf("'snapshot' {")
  const guard = script.indexOf('if (Test-Path -LiteralPath $deploymentMarker', snapshotStart)
  const stagingRemove = script.indexOf('Remove-Item -LiteralPath $staging', snapshotStart)
  assert.ok(guard >= 0 && stagingRemove > guard)
  assert.match(script, /\.deployment-conflict-/)
  assert.match(installer, /Function ShowDeploymentConflict/)
  assert.match(installer, /MessageBox MB_ICONSTOP "该安装目录已属于部署代号 \$2/)
})

test('every installer MessageBox has a silent default so /S never blocks', () => {
  const messages = installer.match(/MessageBox[^\n]*/g) ?? []
  assert.ok(messages.length > 0)
  for (const message of messages) {
    assert.match(message, /\/SD IDOK$/, `missing /SD IDOK: ${message}`)
  }
})

test('installer carries the deployment code through identity, paths and uninstall', () => {
  assert.match(installer, /!ifndef DEPLOYMENT/)
  assert.match(installer, /Name "BeeCodeAI \$\{DEPLOYMENT\}"/)
  assert.match(installer, /InstallDir "\$LOCALAPPDATA\\BeeCodeAI-\$\{DEPLOYMENT\}"/)
  assert.match(installer, /BeeCodeAI \$\{DEPLOYMENT\}\.lnk/)
  assert.match(installer, /Uninstall\\BeeCodeAI \$\{DEPLOYMENT\}/)
  assert.match(installer, /Delete "\$INSTDIR\\deployment"/)
  assert.match(installer, /-Deployment "\$\{DEPLOYMENT\}"/)
})
