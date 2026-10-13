import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import assert from 'node:assert/strict'

const script = await readFile(new URL('./installer-transaction.ps1', import.meta.url), 'utf8')
const installer = await readFile(new URL('./installer.nsi', import.meta.url), 'utf8')
const acceptance = await readFile(
  new URL('./release-acceptance-controller.ps1', import.meta.url),
  'utf8',
)

test('transaction phases are native NSIS; PowerShell only keeps the slim introspection actions', () => {
  const phases = [...installer.matchAll(/-Phase ([\w-]+)/g)].map((match) => match[1])
  assert.deepEqual([...new Set(phases)].sort(), [
    'restore-task-state',
    'save-task-state',
    'stop-processes',
    'uninstall-processes',
  ])
  assert.match(
    script,
    /ValidateSet\('save-task-state', 'restore-task-state', 'stop-processes', 'uninstall-processes'\)/,
  )
  assert.doesNotMatch(installer, /installer-transaction\.ps1" -Phase stage/)
})

test('PowerShell helper no longer owns directory phases or the daemon CLI', () => {
  assert.doesNotMatch(script, /Move-Item/)
  assert.doesNotMatch(script, /\$daemon daemon stop/)
  assert.doesNotMatch(script, /\$daemon daemon uninstall/)
  assert.doesNotMatch(script, /Unregister-ScheduledTask/)
  assert.doesNotMatch(script, /\.deployment-conflict-/)
  assert.doesNotMatch(script, /BEECODEAI_INSTALL_FAIL_PHASE/)
  assert.doesNotMatch(script, /BEECODEAI_ENV/)
})

test('PowerShell helper keeps exact-path process enumeration and task state access', () => {
  assert.match(script, /Get-InstallationProcesses/)
  assert.match(script, /taskkill\.exe"\s+\/PID/)
  assert.match(script, /\/T\s+\/F/)
  assert.match(script, /GetFullPath\(\[string\]\$_\.ExecutablePath\) -ieq \$desktopPath/)
  assert.match(script, /Get-ScheduledTask -TaskName \$TaskName -ErrorAction SilentlyContinue/)
  assert.match(script, /function Save-TaskState/)
  assert.match(script, /function Restore-TaskState/)
})

test('native stage cleans staging/old and enforces the cross-deployment guard', () => {
  assert.match(installer, /Function TransactionStage/)
  assert.match(installer, /RMDir \/r "\$INSTDIR\.staging"/)
  assert.match(installer, /RMDir \/r "\$INSTDIR\.old"/)
  assert.match(installer, /CreateDirectory "\$INSTDIR\.staging"/)
  assert.match(installer, /\.deployment-conflict-/)
  assert.match(installer, /Function ShowDeploymentConflict/)
  const stageStart = installer.indexOf('Function TransactionStage')
  const guard = installer.indexOf('$INSTDIR\\deployment', stageStart)
  const stagingRemove = installer.indexOf('RMDir /r "$INSTDIR.staging"', stageStart)
  assert.ok(guard >= 0 && stagingRemove > guard)
})

test('native swap uses two same-volume directory renames and restores on failure', () => {
  assert.match(installer, /Rename "\$INSTDIR" "\$INSTDIR\.old"/)
  assert.match(installer, /Rename "\$INSTDIR\.staging" "\$INSTDIR"/)
  assert.match(installer, /Rename "\$INSTDIR\.old" "\$INSTDIR"/)
  assert.doesNotMatch(installer, /Move-Item/)
  assert.doesNotMatch(installer, /\.previous/)
})

test('installer writes the deployment marker itself after swap (no BOM, no newline)', () => {
  const start = installer.indexOf('Function TransactionSwap')
  const end = installer.indexOf('FunctionEnd', start)
  const block = installer.slice(start, end)
  assert.match(block, /FileOpen \$1 "\$INSTDIR\\deployment" w/)
  assert.match(block, /FileWrite \$1 "\$\{DEPLOYMENT\}"/)
  assert.match(block, /FileClose \$1/)
  assert.doesNotMatch(block, /FileWrite \$1 "\$\{DEPLOYMENT\}\$\\r\$\\n"/)
  const rename = block.indexOf('Rename "$INSTDIR.staging" "$INSTDIR"')
  const marker = block.indexOf('FileOpen $1 "$INSTDIR\\deployment" w')
  assert.ok(rename >= 0 && marker > rename)
  // 错误检查必须在 FileClose 之前（FileClose 会清掉 FileOpen/FileWrite 的错误标志）。
  const write = block.indexOf('FileWrite $1 "${DEPLOYMENT}"')
  const check = block.indexOf('IfErrors', write)
  const close = block.indexOf('FileClose $1')
  assert.ok(write >= 0 && check > write && close > check)
})

test('daemon install failure is persisted to the install log', () => {
  const start = installer.indexOf('Function RunDaemonInstall')
  const end = installer.indexOf('FunctionEnd', start)
  const block = installer.slice(start, end)
  assert.match(block, /nsExec::ExecToStack/)
  assert.match(block, /beecodeai-install-\$\{BUILD_ID\}\.log/)
  assert.match(block, /FileWrite \$2/)
})

test('rollback swaps the previous installation directory back without keeping versions', () => {
  assert.match(installer, /Function RunRollback/)
  assert.match(installer, /Rename "\$INSTDIR\.old" "\$INSTDIR"/)
  assert.match(
    installer,
    /ElseIf\} \$\{FileExists\} "\$INSTDIR\.staging\\\*\.\*"[\s\S]*RMDir \/r "\$INSTDIR\.staging"/,
  )
  assert.doesNotMatch(installer, /\.previous/)
  assert.doesNotMatch(installer, /\$computerConfigState/)
})

test('task enable/run state is captured before stop and restored on rollback', () => {
  const stopStart = installer.indexOf('Function TransactionStop')
  const save = installer.indexOf('-Phase save-task-state', stopStart)
  const stopCli = installer.indexOf('Call StopDaemonViaCli', stopStart)
  assert.ok(stopStart >= 0 && save > stopStart && stopCli > save)
  assert.match(installer, /-Phase restore-task-state/)
  assert.match(script, /if \(\$wasRunning\) \{[\s\S]*Start-ScheduledTask[\s\S]*\$i -eq 19/)
})

test('stop and uninstall delegate the daemon lifecycle to the daemon CLI', () => {
  assert.match(installer, /daemon stop/)
  assert.match(installer, /daemon uninstall/)
  assert.match(installer, /Function un\.StopDaemonViaCli/)
  assert.match(installer, /Function un\.UninstallDaemonAndProcesses/)
})

test('failure injection is preserved for every transaction phase', () => {
  assert.match(installer, /ReadEnvStr \$0 "BEECODEAI_INSTALL_FAIL_PHASE"/)
  assert.match(installer, /Function InjectFailureFor/)
  for (const phase of ['stop', 'stage', 'validate', 'swap']) {
    assert.match(installer, new RegExp('Push "' + phase + '"\\s*\\n\\s*Call InjectFailureFor'))
  }
  assert.match(installer, /If\} \$0 == "cleanup"/)
  assert.match(installer, /If\} \$0 == "rollback"/)
  assert.match(installer, /If\} \$0 == "uninstall"/)
})

test('validate checks staged binaries and runs before swap or daemon install', () => {
  const validate = installer.indexOf('Call TransactionValidate')
  const swap = installer.indexOf('Call TransactionSwap')
  const daemonInstall = installer.indexOf('Call RunDaemonInstall')
  assert.ok(validate >= 0 && swap > validate && daemonInstall > swap)
  assert.match(installer, /Function TransactionValidate/)
  assert.match(installer, /"\$INSTDIR\.staging\\beecodeai\.exe" --version/)
  assert.match(installer, /findstr\.exe" \/M \/C:"\$\{BUILD_ID\}"/)
})

test('resets the installer working directory before moving the staging directory', () => {
  const staging = installer.indexOf('SetOutPath "\$INSTDIR.staging"')
  const reset = installer.indexOf('SetOutPath "\$PLUGINSDIR"', staging + 1)
  const swap = installer.indexOf('Call TransactionSwap')
  assert.ok(staging >= 0 && reset > staging && swap > reset)
})

test('committed cleanup removes old/staging directories and the task state file', () => {
  assert.match(
    installer,
    /Function TransactionCleanup[\s\S]*RMDir \/r "\$INSTDIR\.old"[\s\S]*RMDir \/r "\$INSTDIR\.staging"/,
  )
  assert.match(installer, /beecodeai-task-state-\$\{DEPLOYMENT\}\.txt/)
})

test('uninstall falls back to schtasks when the daemon binary is gone', () => {
  assert.match(installer, /"schtasks\.exe" \/Delete \/TN/)
  assert.match(installer, /"schtasks\.exe" \/Query \/TN/)
  assert.match(installer, /"schtasks\.exe" \/Change \/TN "\$\{TASK_NAME\}" \/DISABLE/)
})

test('installer and transaction create no inbound firewall rule', () => {
  assert.doesNotMatch(script, /New-NetFirewallRule/)
  assert.doesNotMatch(script, /Remove-NetFirewallRule/)
  assert.doesNotMatch(script, /firewall-state\.json/)
  assert.doesNotMatch(installer, /New-NetFirewallRule/)
  assert.doesNotMatch(installer, /--manage-firewall/)
})

test('acceptance asserts no inbound firewall rule was created', () => {
  assert.match(acceptance, /function Assert-NoFirewallInboundRule/)
  assert.doesNotMatch(acceptance, /New-NetFirewallRule/)
  assert.doesNotMatch(acceptance, /Assert-FirewallAllowAny/)
})

test('daemon health is owned by the CLI while acceptance still reads the published port', () => {
  assert.doesNotMatch(script, /function Test-DaemonHealth/)
  assert.doesNotMatch(installer, /function Test-DaemonHealth/)
  assert.doesNotMatch(installer, /daemon\.runtime\.json/)
  assert.doesNotMatch(installer, /127\.0\.0\.1:9690/)
  assert.match(acceptance, /function Test-DaemonHealth/)
  assert.doesNotMatch(acceptance, /127\.0\.0\.1:9690/)
})

test('silent Setup accepts one opaque install config without opening Desktop', () => {
  assert.match(installer, /StrCpy \$installParameters " \$installParameters"/)
  assert.match(installer, /GetOptions[^\n]+" --config "/)
  assert.match(
    installer,
    /daemon install --deployment "\$\{DEPLOYMENT\}" --no-start --config "\$installConfig"/,
  )
  assert.match(installer, /IfSilent launch_complete interactive_launch/)
  assert.doesNotMatch(installer, /launch-silent/)
})

test('RunDaemonInstall is install-only and never aborts the whole Setup', () => {
  const start = installer.indexOf('Function RunDaemonInstall')
  const end = installer.indexOf('Function CheckWebView2')
  assert.ok(start >= 0 && end > start)
  const body = installer.slice(start, end)
  assert.match(body, /nsExec::ExecToStack[^\n]+daemon install/)
  assert.match(body, /--no-start/)
  assert.match(body, /Pop \$0/)
  assert.doesNotMatch(body, /Abort/)
})

test('unconfigured Setup leaves the daemon task disabled while keeping Desktop separate', () => {
  assert.doesNotMatch(script, /Test-DaemonConfigured/)
  assert.doesNotMatch(installer, /Test-DaemonConfigured/)
  assert.doesNotMatch(script, /Set-DaemonTaskForConfiguration/)
  assert.match(installer, /"schtasks\.exe" \/Change \/TN "\$\{TASK_NAME\}" \/DISABLE/)
  assert.match(
    installer,
    /WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run" "BeeCodeAI \$\{DEPLOYMENT\}"/,
  )
  assert.match(acceptance, /\$expectedConfigured = \[bool\]\$originalConfig\.present/)
  assert.match(acceptance, /Assert-TaskConfigurationState \$expectedConfigured/)
  assert.match(acceptance, /Assert-TaskConfigurationState \$true/)
})

test('daemon task definition stays single-sourced through the CLI', () => {
  assert.doesNotMatch(installer, /New-ScheduledTaskAction/)
  assert.doesNotMatch(script, /Register-ScheduledTask -TaskName \$TaskName -Action/)
  assert.match(installer, /daemon install --deployment/)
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
  assert.equal(installer.indexOf('[Parameter'), -1)
  assert.match(installer, /!ifndef DEPLOYMENT/)
  assert.match(installer, /InstallDir "\$LOCALAPPDATA\\BeeCodeAI-\$\{DEPLOYMENT\}"/)
  assert.match(installer, /-Deployment "\$\{DEPLOYMENT\}"/)
  const stageStart = installer.indexOf('Function TransactionStage')
  const guard = installer.indexOf('$INSTDIR\\deployment', stageStart)
  const stagingRemove = installer.indexOf('RMDir /r "$INSTDIR.staging"', stageStart)
  assert.ok(guard >= 0 && stagingRemove > guard)
  assert.match(installer, /\.deployment-conflict-/)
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
  assert.match(installer, /BeeCodeAI \$\{DEPLOYMENT\}\.lnk/)
  assert.match(installer, /Uninstall\\BeeCodeAI \$\{DEPLOYMENT\}/)
  assert.match(installer, /Delete "\$INSTDIR\\deployment"/)
  assert.match(installer, /-Deployment "\$\{DEPLOYMENT\}"/)
})
