import assert from 'node:assert/strict'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'

import { readVpkVersion, packVersionFromBuildId } from './velopack-version.mjs'
import { deploymentDisplayName } from './display-name.mjs'

const script = await readFile(new URL('./build-windows.mjs', import.meta.url), 'utf8')

describe('Velopack vpk version', () => {
  test('follows the exact velopack dependency pin in Cargo.toml instead of a duplicate constant', async () => {
    const cargoToml = await readFile(new URL('../src-tauri/Cargo.toml', import.meta.url), 'utf8')
    const pin = /^\s*velopack\s*=\s*\{[^}]*version\s*=\s*"=([^"]+)"/m.exec(cargoToml)?.[1]
    assert.ok(pin, 'Cargo.toml must pin velopack to an exact version')
    assert.equal(readVpkVersion(), pin)
  })

  test('rejects a dependency without an exact pin', async () => {
    const file = join(tmpdir(), 'velopack-cargo-' + process.pid + '.toml')
    const wrong = 'velopack = { version = "1.3.0", optional = true }\n'
    await writeFile(file, wrong)
    try {
      assert.throws(() => readVpkVersion(file), /必须以精确版本/)
    } finally {
      await rm(file, { force: true })
    }
  })
})

describe('desktop display name', () => {
  test('matches the Web/mobile product name rule', () => {
    assert.equal(deploymentDisplayName(null), '艺爪编程')
    assert.equal(deploymentDisplayName('prod'), '艺爪编程')
    assert.equal(deploymentDisplayName('dev'), '艺爪编程开发版')
    assert.equal(deploymentDisplayName('v6'), '艺爪编程V6')
    assert.equal(deploymentDisplayName('t4llm'), '艺爪编程T4LLM')
  })
})

describe('Windows desktop icon assets', () => {
  test('icon.ico contains all DPI frames', async () => {
    const ico = await readFile(new URL('../src-tauri/icons/icon.ico', import.meta.url))
    assert.equal(ico.readUInt16LE(0), 0)
    assert.equal(ico.readUInt16LE(2), 1)
    const count = ico.readUInt16LE(4)
    const sizes = []
    for (let i = 0; i < count; i += 1) {
      const offset = 6 + i * 16
      const width = ico[offset] === 0 ? 256 : ico[offset]
      const height = ico[offset + 1] === 0 ? 256 : ico[offset + 1]
      assert.equal(width, height)
      sizes.push(width)
    }
    assert.deepEqual(sizes, [16, 20, 24, 32, 40, 48, 64, 128, 256])
  })

  test('icon.png is a 512 RGBA png (opaque)', async () => {
    const png = await readFile(new URL('../src-tauri/icons/icon.png', import.meta.url))
    assert.equal(png.subarray(1, 4).toString(), 'PNG')
    assert.equal(png.readUInt32BE(16), 512)
    assert.equal(png.readUInt32BE(20), 512)
    // Tauri generate_context 要求 RGBA；alpha 全 255，视觉上没有透明背景。
    assert.equal(png[25], 6)
  })
})

describe('Velopack packVersion mapping', () => {
  test('maps buildId to a monotonic semver', () => {
    assert.equal(packVersionFromBuildId('20261018112352-abcdef123456'), '1.20261018.112352')
    assert.equal(packVersionFromBuildId('20261018010203-abcdef123456'), '1.20261018.10203')
    assert.equal(packVersionFromBuildId('20261018000000-abcdef123456'), '1.20261018.0')
    assert.throws(() => packVersionFromBuildId('not-a-build-id'), /cannot be mapped/)
  })

  test('later same-day build sorts after earlier one', () => {
    const earlier = packVersionFromBuildId('20261018112352-abcdef123456')
    const later = packVersionFromBuildId('20261018120000-abcdef123456')
    assert.ok(later > earlier)
  })
})

describe('Windows desktop build (Velopack)', () => {
  test('forwards the deployment code into the cargo-xwin container', async () => {
    const dockerWrapper = await readFile(new URL('./cargo-xwin-docker', import.meta.url), 'utf8')
    assert.ok(dockerWrapper.includes('-e BEECODEAI_DEPLOYMENT='))
    assert.ok(dockerWrapper.includes('-e BEECODEAI_BUILD_ID='))
  })

  test('routes every cargo invocation through the pinned container wrapper', async () => {
    const cargoWrapper = await readFile(new URL('./cargo', import.meta.url), 'utf8')
    assert.ok(cargoWrapper.includes('cargo-xwin-docker'))
    assert.ok(script.includes("join(root, 'scripts')"))
    assert.ok(!script.includes("'--runner'"))
  })

  test('uses vpk pack with the crate-pinned version and no stub', () => {
    assert.ok(script.includes('const vpkVersion = readVpkVersion()'))
    assert.ok(script.includes('const vpk = resolveVpk(vpkVersion)'))
    assert.ok(script.includes("join(root, '.toolchain', 'vpk'"))
    assert.ok(script.includes('BEECODEAI_VPK'))
    assert.ok(script.includes('pathVpkCandidates'))
    assert.ok(script.includes("'dotnet'"))
    assert.ok(script.includes("'tool', 'install', '--tool-path'"))
    for (const flag of [
      "'[win]'",
      "'pack'",
      "'--noStub'",
      "'--runtime'",
      "'win-x64'",
      "'--channel'",
      "'win'",
      "'--mainExe'",
      "'beecodeai-desktop.exe'",
      "'--delta'",
      "'None'",
      "'--noPortable'",
      "'--framework'",
      "'webview2'",
    ]) {
      assert.ok(script.includes(flag), 'missing ' + flag)
    }
    assert.ok(script.includes('packVersionArg'))
    assert.ok(script.includes("'--pack-version'"))
    assert.ok(script.includes('BEECODEAI_PACK_VERSION'))
    assert.ok(!script.toLowerCase().includes('makensis'))
    assert.ok(!script.includes('installer.nsi'))
    assert.ok(!script.includes('--user'))
  })

  test('assembles the full stage with desktop + loader + daemon seed', () => {
    assert.ok(script.includes("join(stage, 'beecodeai-desktop.exe')"))
    assert.ok(script.includes("join(stage, 'WebView2Loader.dll')"))
    assert.ok(script.includes("join(stage, 'daemon', 'beecodeai.exe')"))
  })

  test('asserts the nupkg has no execution stub and webview2 runtime dependency', () => {
    assert.ok(script.includes("_ExecutionStub.exe"))
    assert.ok(script.includes("'<mainExe>beecodeai-desktop.exe</mainExe>'"))
    assert.ok(script.includes("'<rid>win-x64</rid>'"))
    assert.ok(script.includes("'<runtimeDependencies>webview2</runtimeDependencies>'"))
    assert.ok(script.includes("'lib/app/daemon/beecodeai.exe'"))
  })

  test('emits Setup + ASCII-named feed and records vpkVersion in the audit', () => {
    assert.ok(script.includes("'beecodeai-windows-x64-setup.exe'"))
    assert.ok(script.includes("'desktop-feed'"))
    assert.ok(script.includes("'releases.win.json'"))
    assert.ok(script.includes('  vpkVersion,'))
    assert.ok(script.includes("file: 'beecodeai.exe'"))
    assert.ok(script.includes("file: 'beecodeai-desktop.exe'"))
    assert.ok(script.includes('Buffer.from(buildId)'))
    assert.ok(script.includes('stage: {'))
    assert.ok(script.includes('daemonSeed: seedStage'))
    assert.ok(script.includes('desktop: desktopStage'))
  })

  test('bakes the deployment into the Tauri identity and build env', () => {
    assert.ok(script.includes('productName: displayName'))
    assert.ok(script.includes("'--packTitle',"))
    assert.ok(script.includes('displayName,'))
    assert.ok(script.includes('packTitle: displayName'))
    assert.ok(script.includes("identifier: 'com.beecodeai.desktop.' + deployment"))
    assert.ok(script.includes('BEECODEAI_DEPLOYMENT: deployment'))
    assert.ok(script.includes('process.env.BEECODEAI_DEPLOYMENT = deployment'))
    assert.ok(script.includes('await restoreTauriConf()'))
    assert.ok(script.includes("BEECODEAI_DEVTOOLS === '1' ? 'gui,devtools' : 'gui'"))
  })

  test('moves repoRoot to the top and builds the embedded webapp with the build id', () => {
    const matches = [...script.matchAll(/const repoRoot = /g)]
    assert.equal(matches.length, 1)
    const repoRootIndex = script.indexOf('const repoRoot = ')
    const webappBuildIndex = script.indexOf("run('npm', ['--prefix', join(repoRoot, 'webapp'), 'run', 'build']")
    assert.ok(repoRootIndex >= 0)
    assert.ok(webappBuildIndex > repoRootIndex)
    assert.ok(script.includes('BEECODEAI_BUILD_ID: buildId'))
  })

  test('requires an explicit deployment code and rejects the reserved acceptance code', () => {
    assert.ok(script.includes('deploymentArg(process.argv.slice(5))'))
    assert.match(script, /deployment === 'acceptance'/)
    assert.ok(script.includes('--deployment <code>'))
    assert.ok(!script.includes('binaries/beecodeai-x86_64-pc-windows-msvc.exe'))
  })
})
