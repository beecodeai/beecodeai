import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const deploySh = readFileSync(new URL('./enterprise/deploy.sh', import.meta.url), 'utf8')
const commonSh = readFileSync(new URL('./enterprise/components/lib/common.sh', import.meta.url), 'utf8')
const installPs1 = readFileSync(new URL('./enterprise/install.ps1', import.meta.url), 'utf8')
const dockerInstall = readFileSync(new URL('./enterprise/docker-install', import.meta.url), 'utf8')

test('deploy.sh publishes the stable desktop feed directory', () => {
  assert.ok(deploySh.includes('components/lib/common.sh'))
  assert.ok(commonSh.includes('server-artifacts'))
  assert.ok(commonSh.includes('$src_root/desktop'))
  assert.ok(commonSh.includes('$ARTIFACTS_DIR/desktop'))
  assert.ok(commonSh.includes('desktop update feed') || commonSh.includes('Published desktop'))
})

test('enterprise install.ps1 uses the Velopack silent + daemon install chain', () => {
  assert.ok(installPs1.includes("ArgumentList @('--silent')"))
  assert.ok(!installPs1.includes("'/S'"))
  assert.ok(installPs1.includes('daemon install --deployment $Deployment --no-start --config $Config'))
  assert.ok(installPs1.includes('--host-executable'))
  assert.ok(installPs1.includes('current\\daemon\\beecodeai.exe'))
  assert.ok(installPs1.includes('$target.deployment'))
  assert.ok(installPs1.includes("Set-Content -NoNewline -Path (Join-Path $daemonDir 'deployment')"))
  // 配置写入后必须启动并等待 ready；否则脚本退出时 daemon 仍离线。
  const installIndex = installPs1.indexOf('daemon install --deployment $Deployment --no-start --config')
  const startIndex = installPs1.indexOf('& $daemon daemon start')
  assert.ok(installIndex >= 0)
  assert.ok(startIndex > installIndex)
  assert.ok(installPs1.includes("Fail ('daemon start 退出码 ' + $LASTEXITCODE"))
  // PowerShell 5.1 无 BOM 时按 ANSI 解码中文注释，注释会吞掉下一行。
  assert.equal(installPs1.charCodeAt(0), 0xfeff)
})

test('the component library installs Docker via the bundled docker-install command', () => {
	assert.ok(commonSh.includes('docker_ready'))
	assert.ok(commonSh.includes('"$PACKAGE_DIR/docker-install"'))
	assert.ok(dockerInstall.includes('mirrors.aliyun.com/docker-ce'))
	assert.ok(dockerInstall.includes('docker-compose-plugin'))
})
