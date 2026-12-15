import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { inflateSync } from 'node:zlib'

import { readVpkVersion, packVersionFromBuildId } from './velopack-version.mjs'
import { rewriteWindowsFeed } from './velopack-feed.mjs'
import { deploymentDisplayName } from './display-name.mjs'

const script = await readFile(new URL('./build-windows.mjs', import.meta.url), 'utf8')

/** 解码 8-bit RGBA PNG；仅用于检查图标的 alpha 角点。 */
function decodePngRgba(png) {
  assert.equal(png.subarray(1, 4).toString(), 'PNG')
  let offset = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let interlace = 0
  const idat = []
  while (offset < png.length) {
    const length = png.readUInt32BE(offset)
    const type = png.subarray(offset + 4, offset + 8).toString()
    const data = png.subarray(offset + 8, offset + 8 + length)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
      interlace = data[12]
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'IEND') {
      break
    }
    offset += length + 12
  }
  assert.equal(bitDepth, 8)
  assert.equal(colorType, 6)
  assert.equal(interlace, 0)
  const raw = inflateSync(Buffer.concat(idat))
  const bpp = 4
  const stride = width * 4
  const pixels = Buffer.alloc(height * stride)
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    const prior = y > 0 ? pixels.subarray((y - 1) * stride, y * stride) : null
    const dst = pixels.subarray(y * stride, (y + 1) * stride)
    for (let x = 0; x < stride; x += 1) {
      const left = x >= bpp ? dst[x - bpp] : 0
      const up = prior ? prior[x] : 0
      const upLeft = prior && x >= bpp ? prior[x - bpp] : 0
      let value = row[x]
      if (filter === 1) value += left
      else if (filter === 2) value += up
      else if (filter === 3) value += Math.floor((left + up) / 2)
      else if (filter === 4) {
        const p = left + up - upLeft
        const pa = Math.abs(p - left)
        const pb = Math.abs(p - up)
        const pc = Math.abs(p - upLeft)
        value += pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft
      } else assert.equal(filter, 0)
      dst[x] = value & 0xff
    }
  }
  return { width, height, pixels }
}

function pngAlphaAt(png, x, y) {
  return png.pixels[(y * png.width + x) * 4 + 3]
}

function icoFrame(ico, size) {
  const count = ico.readUInt16LE(4)
  for (let i = 0; i < count; i += 1) {
    const offset = 6 + i * 16
    const width = ico[offset] === 0 ? 256 : ico[offset]
    if (width !== size) continue
    const bytes = ico.readUInt32LE(offset + 8)
    const start = ico.readUInt32LE(offset + 12)
    const data = ico.subarray(start, start + bytes)
    if (data[0] === 0x89 && data.subarray(1, 4).toString() === 'PNG') {
      return { kind: 'png', data }
    }
    assert.equal(data.readUInt32LE(0), 40)
    const frameWidth = data.readInt32LE(4)
    const frameHeight = Math.abs(data.readInt32LE(8)) / 2
    assert.equal(frameWidth, size)
    assert.equal(frameHeight, size)
    return { kind: 'bmp', data, width: frameWidth, height: frameHeight }
  }
  throw new Error('missing icon frame ' + size)
}

function icoAlphaAt(frame, x, y) {
  if (frame.kind === 'png') return pngAlphaAt(decodePngRgba(frame.data), x, y)
  const row = frame.height - 1 - y
  return frame.data[40 + (row * frame.width + x) * 4 + 3]
}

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
    // ICO 帧顺序没有语义（最近一次图标提交把 32 排到了最前），按集合比较。
    assert.deepEqual(
      [...sizes].sort((left, right) => left - right),
      [16, 20, 24, 32, 40, 48, 64, 128, 256],
    )
  })

  test('icon.ico has 2px@48 rounded corners', async () => {
    const ico = await readFile(new URL('../src-tauri/icons/icon.ico', import.meta.url))
    // 2px@48 在 16px 只有 0.67px，抗锯齿后角点不是全透明；256px 的 10.67px 圆角则应完全透明。
    const small = icoFrame(ico, 16)
    assert.ok(icoAlphaAt(small, 0, 0) < 255, '16px corner must be antialiased')
    assert.equal(icoAlphaAt(small, 8, 8), 255)
    const medium32 = icoFrame(ico, 32)
    assert.ok(icoAlphaAt(medium32, 0, 0) > 0 && icoAlphaAt(medium32, 0, 0) < 255, '32px corner must be antialiased')
    assert.equal(icoAlphaAt(medium32, 16, 16), 255)
    const medium48 = icoFrame(ico, 48)
    assert.ok(icoAlphaAt(medium48, 0, 0) > 0 && icoAlphaAt(medium48, 0, 0) < 255, '48px corner must be antialiased')
    assert.equal(icoAlphaAt(medium48, 24, 24), 255)
    const large = icoFrame(ico, 256)
    assert.ok(icoAlphaAt(large, 0, 0) <= 8, '256px corner must be transparent')
    assert.equal(icoAlphaAt(large, 128, 128), 255)
  })

  test('icon.png is a 512 RGBA rounded png', async () => {
    const png = await readFile(new URL('../src-tauri/icons/icon.png', import.meta.url))
    assert.equal(png.subarray(1, 4).toString(), 'PNG')
    assert.equal(png.readUInt32BE(16), 512)
    assert.equal(png.readUInt32BE(20), 512)
    // Tauri generate_context 要求 RGBA；四角透明，中心不透明。
    assert.equal(png[25], 6)
    const decoded = decodePngRgba(png)
    for (const [x, y] of [[0, 0], [511, 0], [0, 511], [511, 511]]) {
      assert.ok(pngAlphaAt(decoded, x, y) <= 8, 'corner must be transparent')
    }
    assert.equal(pngAlphaAt(decoded, 256, 256), 255)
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
  test('runs the pinned image with build id and deployment as container env', () => {
    assert.ok(script.includes("'docker',"))
    assert.ok(script.includes("'run',"))
    assert.ok(!script.includes("'buildx'"))
    assert.ok(script.includes('`BEECODEAI_BUILD_ID=${buildId}`'))
    assert.ok(script.includes('`BEECODEAI_DEPLOYMENT=${deployment}`'))
    assert.ok(script.includes('`TAURI_CONFIG=${tauriConfig}`'))
    assert.ok(script.includes('`CARGO_FEATURES=${features}`'))
    assert.ok(!script.includes("'--build-arg'"))
  })

  test('keeps toolchain caches on the host, outside the Docker build cache', async () => {
    // 缓存路径、锁与 mtime 刷新由 deploy/cargo-cache.mjs 以 CLI 提供（跨模块只走子进程，不 import）。
    // 引导逻辑在 build-windows-lock.mjs：未持锁时经 run-locked 重入自身，锁覆盖整段构建。
    const lockScript = await readFile(
      new URL('./build-windows-lock.mjs', import.meta.url),
      'utf8',
    )
    assert.ok(lockScript.includes("'--paths'"))
    assert.ok(lockScript.includes("'run-locked'"))
    assert.ok(lockScript.includes("'--refresh-mtimes-root'"))
    assert.ok(lockScript.includes('BEECODEAI_BUILD_LOCK_HELD'))
    assert.ok(script.includes('ensureBuildLock('))
    const cargoCache = await readFile(
      new URL('../../../deploy/cargo-cache.mjs', import.meta.url),
      'utf8',
    )
    assert.ok(cargoCache.includes('acquireBuildLock('))
    assert.ok(cargoCache.includes('lock.release()'))
    assert.ok(cargoCache.includes('refreshCargoSourceMtimes(repoRoot)'))
    assert.ok(script.includes("'image', 'inspect'"))
    assert.ok(script.includes("'pull'"))
    for (const mount of ['caches.registry', 'caches.xwin', 'caches.target']) {
      assert.ok(script.includes(mount), mount)
    }
    const dockerfile = await readFile(new URL('../Dockerfile', import.meta.url), 'utf8')
    // 发布编译不再走 docker build：Dockerfile 里只留 source/test 阶段。
    assert.ok(!dockerfile.includes('AS build'))
    assert.ok(!dockerfile.includes('AS out'))
    // 固定 WORKDIR 才能让 target 里的绝对路径跨工作区复用。
    assert.ok(dockerfile.includes('WORKDIR /work'))
    // 镜像 pin 在两处各写一次（Dockerfile 默认 ARG 给测试编译用），必须一致。
    const pinned = /ghcr\.io\/rust-cross\/cargo-xwin@sha256:[0-9a-f]+/.exec(dockerfile)?.[0]
    assert.ok(pinned)
    assert.ok(script.includes(pinned))
  })

  test('uses vpk pack with the crate-pinned version and no stub', () => {
    assert.ok(script.includes('const vpkVersion = readVpkVersion()'))
    assert.ok(script.includes('const vpk = resolveVpk(vpkVersion)'))
    assert.ok(!script.includes('.toolchain'))
    assert.ok(!script.includes('BEECODEAI_VPK'))
    assert.ok(script.includes('pathVpkCandidates'))
    assert.ok(script.includes('dotnet tool install --global vpk --version'))
    for (const flag of [
      "'[win]'",
      "'pack'",
      "'--noStub'",
      "'--runtime'",
      "'win-x64'",
      "'--channel'",
      "'windows'",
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
    // vpk pack 不接受 --user；docker run 的 --user 不在这条命令里。
    const vpkCall = script.slice(script.indexOf('await run(vpk, ['), script.indexOf('const generatedNupkgName'))
    assert.ok(!vpkCall.includes('--user'))
    assert.ok(vpkCall.includes("'pack'"))
  })

  test('assembles the full stage with desktop + loader + daemon seed', () => {
    assert.ok(script.includes("join(stage, 'beecodeai-desktop.exe')"))
    assert.ok(script.includes("join(stage, 'WebView2Loader.dll')"))
    assert.ok(script.includes("join(stage, 'daemon', 'beecodeai.exe')"))
  })

  test('bundles the non-prod install script as a sidecar and asserts the nupkg member', () => {
    assert.ok(script.includes("const installScriptName = 'install-server.sh'"))
    assert.ok(script.includes("join(repoRoot, 'build', 'install-quick.sh')"))
    assert.ok(script.includes("deployment !== 'prod'"))
    assert.ok(script.includes(`script.includes('BUILD_ID="' + buildId + '"')`))
    assert.ok(script.includes("requiredMembers.push('lib/app/' + installScriptName)"))
    assert.ok(script.includes('await chmod(sidecar, 0o644)'))
    // prod 不复制 sidecar，仍走站点脚本。
    assert.ok(script.includes("requiredMembers = ["))
  })

  test('asserts the nupkg has no execution stub and webview2 runtime dependency', () => {
    assert.ok(script.includes("_ExecutionStub.exe"))
    assert.ok(script.includes("'<mainExe>beecodeai-desktop.exe</mainExe>'"))
    assert.ok(script.includes("'<rid>win-x64</rid>'"))
    assert.ok(script.includes("'<runtimeDependencies>webview2</runtimeDependencies>'"))
    assert.ok(script.includes("'lib/app/daemon/beecodeai.exe'"))
  })

  test('emits Setup + ASCII-named feed and records vpkVersion in the audit', () => {
    assert.ok(script.includes("'beecodeai-setup-windows-x64.exe'"))
    assert.ok(script.includes("'desktop-feed'"))
    assert.ok(script.includes("'releases.windows.json'"))
    assert.ok(script.includes('  vpkVersion,'))
    assert.ok(script.includes("file: 'beecodeai.exe'"))
    assert.ok(script.includes("file: 'beecodeai-desktop.exe'"))
    assert.ok(script.includes('Buffer.from(buildId)'))
    assert.ok(script.includes('stage: {'))
    assert.ok(script.includes('daemonSeed: seedStage'))
    assert.ok(script.includes('desktop: desktopStage'))
  })

  test('bakes the deployment into the Tauri identity and build args', () => {
    assert.ok(script.includes('productName: displayName'))
    assert.ok(script.includes("'--packTitle',"))
    assert.ok(script.includes('displayName,'))
    assert.ok(script.includes('packTitle: displayName'))
    assert.ok(script.includes("identifier: 'com.beecodeai.desktop.' + deployment"))
    // 部署代号与 Build ID 走 docker build 的 build-arg，不再改写仓库内的 tauri.conf.json。
    assert.ok(script.includes('`BEECODEAI_DEPLOYMENT=${deployment}`'))
    assert.ok(script.includes('`BEECODEAI_BUILD_ID=${buildId}`'))
    assert.ok(script.includes('`TAURI_CONFIG=${tauriConfig}`'))
    assert.ok(script.includes("'gui,devtools,tauri/custom-protocol'"))
    assert.ok(script.includes("'gui,tauri/custom-protocol'"))
    assert.ok(!script.includes('restoreTauriConf'))
  })

  test('builds the shared webapp only when the caller did not already do it', () => {
    const matches = [...script.matchAll(/const repoRoot = /g)]
    assert.equal(matches.length, 1)
    assert.ok(script.includes("includes('--webapp-dist-ready')"))
    const guardIndex = script.indexOf('if (!webappDistReady) {')
    const buildIndex = script.indexOf("await run('npm', ['run', 'build']")
    assert.ok(guardIndex >= 0)
    assert.ok(buildIndex > guardIndex)
    assert.ok(script.includes('BEECODEAI_BUILD_ID: buildId'))
  })

  test('requires an explicit deployment code and rejects the reserved acceptance code', () => {
    assert.ok(script.includes('deploymentArg(process.argv.slice(5))'))
    assert.match(script, /deployment === 'acceptance'/)
    assert.ok(script.includes('--deployment <code>'))
    assert.ok(!script.includes('binaries/beecodeai-x86_64-pc-windows-msvc.exe'))
  })
})
describe('rewriteWindowsFeed', () => {
  test('顶层与 Assets[].FileName 同指重命名后的文件', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'velopack-feed-'))
    const path = join(dir, 'releases.windows.json')
    await writeFile(
      path,
      JSON.stringify({
        FileName: 'BeeCodeAI-Desktop-prod-1.20261215.74938-windows-full.nupkg',
        Assets: [
          { FileName: 'BeeCodeAI-Desktop-prod-1.20261215.74938-windows-full.nupkg' },
          { FileName: 'unrelated.nupkg' },
        ],
      }),
    )
    await rewriteWindowsFeed(path, {
      from: 'BeeCodeAI-Desktop-prod-1.20261215.74938-windows-full.nupkg',
      to: 'beecodeai-desktop-windows-x64-20261215074938-ed920b76b6b6-full.nupkg',
    })
    const doc = JSON.parse(await readFile(path, 'utf8'))
    assert.equal(
      doc.FileName,
      'beecodeai-desktop-windows-x64-20261215074938-ed920b76b6b6-full.nupkg',
    )
    assert.equal(doc.Assets[0].FileName, doc.FileName)
    assert.equal(doc.Assets[1].FileName, 'unrelated.nupkg')
    await rm(dir, { recursive: true, force: true })
  })
})
