import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const deploySh = readFileSync(new URL('./enterprise/deploy.sh', import.meta.url), 'utf8')
const installPs1 = readFileSync(new URL('./enterprise/install.ps1', import.meta.url), 'utf8')

test('deploy.sh publishes the stable desktop feed directory', () => {
  assert.ok(deploySh.includes('server-artifacts'))
  assert.ok(deploySh.includes('$src_root/desktop'))
  assert.ok(deploySh.includes('$ARTIFACTS_DIR/desktop'))
  assert.ok(deploySh.includes('desktop update feed') || deploySh.includes('Published desktop'))
})

test('enterprise install.ps1 uses the Velopack silent + daemon install chain', () => {
  assert.ok(installPs1.includes("ArgumentList @('--silent')"))
  assert.ok(!installPs1.includes("'/S'"))
  assert.ok(installPs1.includes('daemon install --deployment $Deployment --no-start --config $Config'))
  assert.ok(installPs1.includes('--host-executable'))
  assert.ok(installPs1.includes('current\\daemon\\beecodeai.exe'))
  assert.ok(installPs1.includes('$target.deployment'))
  assert.ok(installPs1.includes("Set-Content -NoNewline -Path (Join-Path $daemonDir 'deployment')"))
})
