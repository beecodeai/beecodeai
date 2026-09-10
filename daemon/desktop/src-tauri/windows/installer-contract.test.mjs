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

test('installer owns an explicit inbound allow rule for the daemon callback', () => {
  assert.match(script, /New-NetFirewallRule[\s\S]*Direction Inbound[\s\S]*Protocol TCP[\s\S]*LocalPort 9690[\s\S]*Action Allow/)
  assert.match(script, /Set-NetFirewallRule[\s\S]*-Action Allow/)
  assert.match(script, /Get-NetFirewallApplicationFilter[\s\S]*GetFullPath\(\[string\]\$filter\.Program\)/)
  assert.match(script, /Remove-NetFirewallRule[\s\S]*Get-BeeCodeAiFirewallRules/)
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
  assert.match(installer, /WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run" "BeeCodeAI"/)
  assert.match(acceptance, /\$expectedConfigured = \[bool\]\$originalConfig\.present/)
  assert.match(acceptance, /Assert-TaskConfigurationState \$expectedConfigured/)
  assert.match(acceptance, /Assert-TaskConfigurationState \$true/)
})

test('rollback restores the daemon config file together with the installed binaries', () => {
  assert.match(script, /\.beecodeai-v6\\daemon-config\.json/)
  assert.match(script, /daemon-config-present\.txt/)
  assert.match(script, /Copy-Item -LiteralPath \$computerConfigState -Destination \$computerConfig -Force/)
  assert.match(script, /Remove-Item -LiteralPath \$computerConfig -Force/)
})
