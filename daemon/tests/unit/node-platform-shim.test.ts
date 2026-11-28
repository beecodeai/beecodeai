import { describe, expect, it } from 'vitest'
import {
  nodePlatformShimPath,
  resolveCoreRuntimePrefix,
  withAndroidNodePlatformShim,
} from '../../src/runtime/node-platform-shim'

const CORE = '/data/user/0/com.beecodeai.app/files/runtime/usr'
const alwaysExists = () => true

describe('withAndroidNodePlatformShim — 只给安装子进程注入', () => {
  it('android 上追加 --require，不覆盖调用方已有的 NODE_OPTIONS', () => {
    const env = withAndroidNodePlatformShim(
      { PATH: '/x', NODE_OPTIONS: '--max-old-space-size=512' },
      { platform: 'android', corePrefix: CORE, fileExists: alwaysExists },
    )
    expect(env.NODE_OPTIONS).toBe(
      `--max-old-space-size=512 --require=${nodePlatformShimPath(CORE)}`,
    )
    // 入参不被修改
    expect(env.PATH).toBe('/x')
  })

  it('没有既有 NODE_OPTIONS 时只写 --require', () => {
    const env = withAndroidNodePlatformShim(
      {},
      { platform: 'android', corePrefix: CORE, fileExists: alwaysExists },
    )
    expect(env.NODE_OPTIONS).toBe(`--require=${nodePlatformShimPath(CORE)}`)
  })

  it('非 android 原样返回，不带 shim', () => {
    for (const platform of ['linux', 'darwin', 'win32'] as const) {
      const env = withAndroidNodePlatformShim(
        { NODE_OPTIONS: '--enable-source-maps' },
        { platform, corePrefix: CORE, fileExists: alwaysExists },
      )
      expect(env.NODE_OPTIONS).toBe('--enable-source-maps')
    }
  })

  it('shim 缺失时报错，不静默装出空壳', () => {
    expect(() =>
      withAndroidNodePlatformShim(
        {},
        { platform: 'android', corePrefix: CORE, fileExists: () => false },
      ),
    ).toThrowError(/缺少安装期 Node 平台 shim/)
  })

  it('核心前缀优先取 PREFIX，缺失时从可执行文件反推', () => {
    expect(resolveCoreRuntimePrefix({ PREFIX: CORE }, '/ignored/bin/bun')).toBe(CORE)
    expect(resolveCoreRuntimePrefix({}, '/data/x/runtime/usr/bin/bun')).toBe('/data/x/runtime/usr')
  })
})
