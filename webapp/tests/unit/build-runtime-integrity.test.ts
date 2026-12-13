import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
// 构建脚本是 .mjs，没有类型声明；这里只验证 integrity 策略表的生成规则。
// @ts-expect-error - plain ESM build script
import { writeRuntimeIntegrity } from '../../scripts/build-runtime-integrity.mjs'

const lock = JSON.parse(
  readFileSync(join(process.cwd(), '../deploy/android-runtime/packages.lock.json'), 'utf8'),
)
// 清单里只有路径：libicu 版本 = 文件名第一个与最后一个下划线之间那段。
const icuEntry = lock.files.find((entry: { path: string }) =>
  entry.path.startsWith('debs/libicu_'),
) as {
  path: string
}
const icuVersion = icuEntry.path.split('/').pop()!.split('_').slice(1, -1).join('_')
const icuMajor = icuVersion.split('.')[0]

let root = ''

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'runtime-integrity-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

const lockPath = join(process.cwd(), '../deploy/android-runtime/packages.lock.json')

function makeRuntime() {
  const runtime = join(root, 'runtime')
  mkdirSync(join(runtime, 'usr/bin'), { recursive: true })
  mkdirSync(join(runtime, 'usr/lib'), { recursive: true })
  mkdirSync(join(runtime, 'server/dist'), { recursive: true })
  mkdirSync(join(runtime, 'daemon'), { recursive: true })
  mkdirSync(join(runtime, 'db'), { recursive: true })
  mkdirSync(join(runtime, 'server/drizzle/meta'), { recursive: true })
  for (const path of [
    'usr/bin/bun',
    'usr/lib/libmeilisearch.so',
    'usr/lib/libbun.so',
    'usr/lib/libbunhost.so',
    `usr/lib/libicuuc.so.${icuVersion}`,
    `usr/lib/libicui18n.so.${icuVersion}`,
    'usr/lib/libcrypto.so.3',
    'usr/lib/libssl.so.3',
    'usr/lib/libxml2.so.16.1.4',
    'usr/lib/libz.so.1.3.2',
    'usr/lib/libandroid-execinfo.so',
    'server/dist/index.js',
    'daemon/index.js',
    'daemon/.hidden.js',
    'db/pglite-server.js',
    'db/pglite.wasm',
    'db/pglite.data',
    'db/initdb.wasm',
    'db/seed.tar.zst',
    'server/drizzle/meta/_journal.json',
  ]) {
    writeFileSync(join(runtime, path), path)
  }
  symlinkSync('bun', join(runtime, 'usr/bin/bunx'))
  symlinkSync(`libicuuc.so.${icuVersion}`, join(runtime, `usr/lib/libicuuc.so.${icuMajor}`))
  symlinkSync(`libicui18n.so.${icuVersion}`, join(runtime, `usr/lib/libicui18n.so.${icuMajor}`))
  symlinkSync('libxml2.so.16.1.4', join(runtime, 'usr/lib/libxml2.so.16'))
  symlinkSync('libz.so.1.3.2', join(runtime, 'usr/lib/libz.so.1'))
  return runtime
}

describe('writeRuntimeIntegrity', () => {
  it('collects the fixed start-up set plus server/daemon assets', () => {
    const runtime = makeRuntime()
    const payload = writeRuntimeIntegrity({ runtimeRoot: runtime, lockPath })
    const paths = payload.files.map((entry: { path: string }) => entry.path)
    expect(paths).toContain('usr/bin/bun')
    expect(paths).toContain('usr/lib/libmeilisearch.so')
    expect(paths).toContain('server/dist/index.js')
    expect(paths).toContain('daemon/index.js')
    // 隐藏文件不是启动资产：不进策略表，体积小、也不会因为 npm 打包差异抖动。
    expect(paths).not.toContain('daemon/.hidden.js')
  })

  it('collects the PGlite db assets and server migrations, so a corrupt runtime is repaired at startup', () => {
    const runtime = makeRuntime()
    const payload = writeRuntimeIntegrity({ runtimeRoot: runtime, lockPath })
    const paths = payload.files.map((entry: { path: string }) => entry.path)
    // db/ 全是 PGlite 的启动资产（构建守卫 REQUIRED_RUNTIME_FILES 也是这 5 个）：
    // pglite-server.js 是 :database 入口，pglite.wasm/pglite.data 是 PGlite 运行时资源，
    // seed.tar.zst 是首启种子；initdb.wasm 设备上不跑 initdb，按同一份资产集一起校验。
    // server/drizzle 是服务端启动时必读的迁移目录：读不到 meta/_journal.json 直接抛错，服务端起不来。
    for (const path of [
      'db/pglite-server.js',
      'db/pglite.wasm',
      'db/pglite.data',
      'db/initdb.wasm',
      'db/seed.tar.zst',
      'server/drizzle/meta/_journal.json',
    ]) {
      expect(paths).toContain(path)
    }
  })

  it('records size and sha256, and drops the old exec column', () => {
    const runtime = makeRuntime()
    const payload = writeRuntimeIntegrity({ runtimeRoot: runtime, lockPath })
    const node = payload.files.find((entry: { path: string }) => entry.path === 'usr/lib/libbun.so')
    expect(node.size).toBe(Buffer.byteLength('usr/lib/libbun.so'))
    expect(node.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(Object.keys(node).sort()).toEqual(['path', 'sha256', 'size'])
    expect(readReadBack(runtime).version).toBe(1)
  })

  it('records symlink targets so recovery can rebuild them', () => {
    const runtime = makeRuntime()
    const payload = writeRuntimeIntegrity({ runtimeRoot: runtime, lockPath })
    const targets = new Map(
      payload.links.map((entry: { path: string; target: string }) => [entry.path, entry.target]),
    )
    expect(targets.get('usr/bin/bunx')).toBe('bun')
    expect(targets.get('usr/lib/libz.so.1')).toBe('libz.so.1.3.2')
    expect(readlinkSync(join(runtime, 'usr/lib/libz.so.1'))).toBe('libz.so.1.3.2')
  })

  it('fails loudly when a required link is missing from the runtime', () => {
    const runtime = makeRuntime()
    rmSync(join(runtime, 'usr/bin/bunx'))
    expect(() => writeRuntimeIntegrity({ runtimeRoot: runtime, lockPath })).toThrow(
      /链接在运行树里不存在：usr\/bin\/bunx/,
    )
  })
})

function readReadBack(runtime: string) {
  return JSON.parse(readFileSync(join(runtime, 'integrity.json'), 'utf8'))
}
