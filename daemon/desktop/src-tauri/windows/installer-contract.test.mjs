import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import assert from 'node:assert/strict'

const script = await readFile(new URL('./installer-transaction.ps1', import.meta.url), 'utf8')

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
