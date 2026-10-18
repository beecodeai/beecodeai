import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, test } from 'node:test'

const script = await readFile(new URL('./build-windows.mjs', import.meta.url), 'utf8')

describe('Windows desktop build', () => {
  test('installer runs as the current user without elevation', async () => {
    const installer = await readFile(new URL('../src-tauri/windows/installer.nsi', import.meta.url), 'utf8')
    assert.match(installer, /RequestExecutionLevel user/)
    assert.doesNotMatch(installer, /RequestExecutionLevel admin/)
  })

  test('routes every cargo invocation through the pinned container wrapper', async () => {
    const cargoWrapper = await readFile(new URL('./cargo', import.meta.url), 'utf8')

    assert.ok(cargoWrapper.includes('cargo-xwin-docker'))
    assert.ok(script.includes("PATH: `${join(root, 'scripts')}:${process.env.PATH ?? ''}`"))
    assert.ok(!script.includes("'--runner'"))
  })

  test('enables the gui feature for the Windows release build', async () => {
    assert.ok(script.includes('"--features"'))
    // gui 特性以单引号传入，且 devtools 构建为 'gui,devtools'。
    assert.match(script, /['"]gui(,devtools)?['"]/)
  })

  test('runs makensis as the current user so build outputs are not root-owned', async () => {
    assert.ok(script.includes('const uid = process.getuid()'))
    assert.ok(script.includes('const gid = process.getgid()'))
    assert.ok(script.includes("'--user', `${uid}:${gid}`"))
    assert.ok(script.includes("'--tmpfs', `/winehome:uid=${uid},gid=${gid},exec`"))
    assert.ok(script.includes("'-e', 'HOME=/winehome'"))
  })

  test('moves repoRoot to the top and builds the embedded webapp with the build id', async () => {
    const matches = [...script.matchAll(/const repoRoot = /g)]
    assert.equal(matches.length, 1)
    const repoRootIndex = script.indexOf('const repoRoot = ')
    const webappBuildIndex = script.indexOf("run('npm', ['--prefix', join(repoRoot, 'webapp'), 'run', 'build']")
    assert.ok(repoRootIndex >= 0)
    assert.ok(webappBuildIndex > repoRootIndex)
    assert.ok(script.includes('BEECODEAI_BUILD_ID: buildId'))
    assert.ok(!script.includes("await run('npm', ['run', 'build'])"))
  })

  test('injects the deployment app env before building the embedded webapp', async () => {
    const appEnvIndex = script.indexOf('process.env.BEECODEAI_APP_ENV = deployment')
    const webappBuildIndex = script.indexOf("run('npm', ['--prefix', join(repoRoot, 'webapp'), 'run', 'build']")
    assert.ok(appEnvIndex >= 0)
    assert.ok(webappBuildIndex > appEnvIndex)
  })

  test('writes stable release filenames instead of builder absolute paths', async () => {
    assert.ok(script.includes("file: 'beecodeai.exe'"))
    assert.ok(script.includes("file: 'beecodeai-desktop.exe'"))
    assert.ok(script.includes("file: 'beecodeai-windows-x64-setup.exe'"))
    assert.ok(!script.includes('file: daemon'))
    assert.ok(!script.includes('file: desktopExe'))
    assert.ok(!script.includes('file: setup'))
    assert.ok(script.includes('Buffer.from(buildId)'))
    assert.ok(
      (await readFile(new URL('./cargo-xwin-docker', import.meta.url), 'utf8')).includes(
        '-e BEECODEAI_BUILD_ID=',
      ),
    )
  })
})
test('requires an explicit deployment code and rejects the reserved acceptance code', async () => {
  assert.ok(script.includes('deploymentArg(process.argv.slice(5))'))
  assert.ok(!script.includes('deploy/deployment-code'))
  assert.match(script, /deployment === 'acceptance'/)
  assert.ok(script.includes('--deployment <code>'))
})

test('bakes the deployment into the Tauri identity and NSIS package', async () => {
  assert.ok(script.includes('productName: `BeeCodeAI ${deployment}`'))
  assert.ok(script.includes('identifier: `com.beecodeai.desktop.${deployment}`'))
  assert.ok(script.includes('TAURI_CONFIG: tauriConfig'))
  assert.ok(script.includes('const originalTauriConf = await readFile(tauriConfPath, "utf8")'))
  assert.ok(script.includes('await restoreTauriConf()'))
  assert.ok(script.includes('`/DDEPLOYMENT=${deployment}`'))
})
