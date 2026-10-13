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

test('transaction keeps only the slim phase set', () => {
  assert.match(
    script,
    /ValidateSet\('stage', 'stop', 'validate', 'swap', 'cleanup', 'rollback', 'uninstall'\)/,
  )
  for (const removed of ['register', 'configure', 'launch', 'launch-silent', 'snapshot']) {
    assert.doesNotMatch(script, new RegExp("'" + removed + "' \\{"))
  }
})

test('installer and transaction create no inbound firewall rule', () => {
  assert.doesNotMatch(script, /New-NetFirewallRule/)
  assert.doesNotMatch(script, /Remove-NetFirewallRule/)
  assert.doesNotMatch(script, /firewall-state\.json/)
  assert.doesNotMatch(installer, /--manage-firewall/)
  assert.match(script, /& \$daemon daemon uninstall/)
})

test('acceptance asserts no inbound firewall rule was created', () => {
  assert.match(acceptance, /function Assert-NoFirewallInboundRule/)
  assert.doesNotMatch(acceptance, /New-NetFirewallRule/)
  assert.doesNotMatch(acceptance, /Assert-FirewallAllowAny/)
})

test('daemon health is owned by the CLI while acceptance still reads the published port', () => {
  assert.doesNotMatch(script, /function Test-DaemonHealth/)
  assert.doesNotMatch(script, /daemon\.runtime\.json/)
  assert.doesNotMatch(script, /127\.0\.0\.1:9690/)
  assert.match(acceptance, /function Test-DaemonHealth/)
  assert.doesNotMatch(acceptance, /127\.0\.0\.1:9690/)
})

test('transaction delegates stop and uninstall to the daemon CLI', () => {
  assert.match(script, /function Stop-DaemonViaCli[\s\S]*& \$daemon daemon stop/)
  assert.match(script, /'uninstall' \{[\s\S]*& \$daemon daemon uninstall/)
  assert.doesNotMatch(script, /function Configure-Firewall/)
  assert.doesNotMatch(script, /function Remove-Firewall/)
  assert.doesNotMatch(script, /function Register-TaskIfMissing/)
})

test('silent Setup accepts one opaque install config without opening Desktop', () => {
  assert.match(installer, /StrCpy \$installParameters " \$installParameters"/)
  assert.match(installer, /GetOptions[^\n]+" --config "/)
  assert.match(
    installer,
    /daemon install --deployment "\$\{DEPLOYMENT\}" --no-start --config "\$installConfig"/,
  )
  assert.match(installer, /IfSilent launch_complete interactive_launch/)
  assert.doesNotMatch(script, /launch-silent/)
})

test('RunDaemonInstall is install-only and never aborts the whole Setup', () => {
  const start = installer.indexOf('Function RunDaemonInstall')
  const end = installer.indexOf('Function CheckWebView2')
  assert.ok(start >= 0 && end > start)
  const body = installer.slice(start, end)
  assert.match(body, /nsExec::ExecToLog[^\n]+daemon install/)
  assert.match(body, /--no-start/)
  assert.match(body, /Pop \$0/)
  assert.doesNotMatch(body, /Abort/)
})

test('validate runs before any task registration or start', () => {
  const validate = installer.indexOf('Push "validate"')
  const daemonInstall = installer.indexOf('Call RunDaemonInstall')
  assert.ok(validate >= 0 && daemonInstall > validate)
})

test('rollback restores the previous task enable state', () => {
  assert.match(script, /function Save-TaskState/)
  assert.match(script, /function Restore-TaskState/)
  assert.match(script, /'stop' \{[\s\S]*Save-TaskState[\s\S]*Disable-ScheduledTask/)
  assert.match(script, /'rollback' \{[\s\S]*Restore-TaskState/)
})

test('resets the installer working directory before moving the staging directory', () => {
  const staging = installer.indexOf('SetOutPath "$INSTDIR.staging"')
  const reset = installer.indexOf('SetOutPath "$PLUGINSDIR"', staging + 1)
  const swap = installer.indexOf('Push "swap"')
  assert.ok(staging >= 0 && reset > staging && swap > reset)
})

test('records the task state before stopping it and waits for restart on rollback', () => {
  const stopStart = script.indexOf("'stop' {")
  const save = script.indexOf('Save-TaskState', stopStart)
  const stopCli = script.indexOf('Stop-DaemonViaCli', stopStart)
  assert.ok(save >= 0 && stopCli > save)
  assert.match(script, /if \(\$wasRunning\) \{[\s\S]*Start-ScheduledTask[\s\S]*\$i -eq 19/)
})

test('unconfigured Setup leaves the daemon task disabled while keeping Desktop separate', () => {
  assert.doesNotMatch(script, /function Test-DaemonConfigured/)
  assert.doesNotMatch(script, /function Set-DaemonTaskForConfiguration/)
  assert.match(script, /Stop-DaemonViaCli/)
  assert.match(
    installer,
    /WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run" "BeeCodeAI \$\{DEPLOYMENT\}"/,
  )
  assert.match(acceptance, /\$expectedConfigured = \[bool\]\$originalConfig\.present/)
  assert.match(acceptance, /Assert-TaskConfigurationState \$expectedConfigured/)
  assert.match(acceptance, /Assert-TaskConfigurationState \$true/)
})

test('daemon task definition stays single-sourced through the CLI', () => {
  assert.doesNotMatch(script, /New-ScheduledTaskAction/)
  assert.doesNotMatch(script, /Register-ScheduledTask -TaskName \$TaskName -Action/)
  assert.match(installer, /daemon install --deployment/)
})

test('rollback swaps the previous installation directory back without keeping versions', () => {
  assert.match(script, /\$staging = \$Root \+ '\.staging'/)
  assert.match(script, /\$old = \$Root \+ '\.old'/)
  assert.match(script, /Move-Item -LiteralPath \$Root -Destination \$old/)
  assert.match(script, /Move-Item -LiteralPath \$staging -Destination \$Root/)
  assert.doesNotMatch(script, /\.previous/)
  assert.doesNotMatch(script, /\$computerConfigState/)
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
  assert.match(script, /\$env:BEECODEAI_ENV = \$Deployment/)
  const stageStart = script.indexOf("'stage' {")
  const guard = script.indexOf('if (Test-Path -LiteralPath $deploymentMarker', stageStart)
  const stagingRemove = script.indexOf('Remove-Item -LiteralPath $staging', stageStart)
  assert.ok(guard >= 0 && stagingRemove > guard)
  assert.match(script, /\.deployment-conflict-/)
  assert.match(installer, /Function ShowDeploymentConflict/)
  assert.match(installer, /MessageBox MB_ICONSTOP "该安装目录已属于部署代号 \$2/)
})

test('every installer MessageBox has a silent default so /S never blocks', () => {
  const messages = installer.match(/MessageBox[^\n]*/g) ?? []
  assert.ok(messages.length > 0)
  for (const message of messages) {
    assert.match(message, /\/SD IDOK$/, 'missing /SD IDOK: ' + message)
  }
})

test('installer declares non-elevated (user) execution level', () => {
  assert.match(installer, /RequestExecutionLevel user/)
  assert.doesNotMatch(installer, /RequestExecutionLevel admin/)
})

test('installer carries the deployment code through identity, paths and uninstall', () => {
  assert.match(installer, /!ifndef DEPLOYMENT/)
  assert.match(installer, /Name "艺爪编程 \$\{DEPLOYMENT\}"/)
  assert.match(installer, /InstallDir "\$LOCALAPPDATA\\BeeCodeAI-\$\{DEPLOYMENT\}"/)
  assert.match(installer, /艺爪编程 \$\{DEPLOYMENT\}\.lnk/)
  assert.match(installer, /Delete "\$SMPROGRAMS\\BeeCodeAI \$\{DEPLOYMENT\}\.lnk"/)
  assert.match(installer, /艺爪编程 \$\{DEPLOYMENT\}\.lnk/)
  assert.match(installer, /BeeCodeAI \$\{DEPLOYMENT\}\.lnk/)
  assert.match(installer, /Uninstall\\BeeCodeAI \$\{DEPLOYMENT\}/)
  assert.match(installer, /Delete "\$INSTDIR\\deployment"/)
  assert.match(installer, /-Deployment "\$\{DEPLOYMENT\}"/)
})
