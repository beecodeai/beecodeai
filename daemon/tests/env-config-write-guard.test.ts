/**
 * 启动写入守卫（E）：开发构建不能写部署数据目录。
 *
 * 判据按最终路径的最后一个 `.beecodeai*` 段进行；该段之后出现 `workdirs` 才算
 * 工作区子路径。这样 HOME 上层含 `workdirs`（任务工作区下的临时 HOME）不会把
 * 真正的部署根误判成安全目录。
 */

import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  assertSafeDaemonWriteTargets,
  daemonWriteGuardMessage,
  isDevelopmentBuild,
  isProductionPath,
} from '../src/env-config'

const HOME = '/home/ubuntu'
const ROOT = join(HOME, '.beecodeai-prod')
const WORKDIR = join(ROOT, 'tasks', '45855', 'workdirs', '75')

describe('isProductionPath', () => {
  it('识别正式部署根与部署内 DB', () => {
    expect(isProductionPath(ROOT)).toBe(true)
    expect(isProductionPath(join(ROOT, 'beecodeai-prod.db'))).toBe(true)
    expect(isProductionPath(join(HOME, '.beecodeai'))).toBe(true)
  })

  it('放行 Agent 工作区子路径', () => {
    expect(isProductionPath(WORKDIR)).toBe(false)
    expect(isProductionPath(join(WORKDIR, 'daemon', 'data'))).toBe(false)
    expect(isProductionPath(join(ROOT, 'workdirs', '1'))).toBe(false)
  })

  it('HOME 上层含 workdirs 时仍识别临时 HOME 下的部署根', () => {
    const temporaryHome = join(WORKDIR, 'tmp', 'home')
    expect(isProductionPath(join(temporaryHome, '.beecodeai-prod'))).toBe(true)
    expect(isProductionPath(join(temporaryHome, '.beecodeai-prod', 'beecodeai-prod.db'))).toBe(true)
  })

  it('解析相对路径后再判定', () => {
    expect(isProductionPath(resolve(WORKDIR, '../../../..'))).toBe(true)
  })

  it('普通临时目录放行；名字像部署根时保守拦截', () => {
    expect(isProductionPath('/tmp/foo')).toBe(false)
    expect(isProductionPath('/tmp/foo/.beecodeai-prod')).toBe(true)
  })

  it('嵌套部署内 DB 只按最后一个部署段判定', () => {
    expect(
      isProductionPath(join(WORKDIR, 'tmp', 'home', '.beecodeai-prod', 'beecodeai-prod.db')),
    ).toBe(true)
  })
})

describe('isDevelopmentBuild', () => {
  it('没有 buildId 或不是编译产物都算开发构建', () => {
    expect(isDevelopmentBuild({ buildId: undefined, compiled: true })).toBe(true)
    expect(isDevelopmentBuild({ buildId: '', compiled: true })).toBe(true)
    expect(isDevelopmentBuild({ buildId: '20261215000000-aaaaaaaaaaaa', compiled: false })).toBe(
      true,
    )
  })

  it('编译产物 + buildId 才算正式构建', () => {
    expect(isDevelopmentBuild({ buildId: '20261215000000-aaaaaaaaaaaa', compiled: true })).toBe(
      false,
    )
  })
})

describe('assertSafeDaemonWriteTargets', () => {
  it('开发构建写部署根 → 抛守卫错误', () => {
    expect(() =>
      assertSafeDaemonWriteTargets({
        dataDir: ROOT,
        dbPath: join(ROOT, 'beecodeai-prod.db'),
        buildId: undefined,
        compiled: false,
      }),
    ).toThrow(/拒绝启动/)
  })

  it('开发构建写临时目录 → 放行', () => {
    expect(() =>
      assertSafeDaemonWriteTargets({
        dataDir: '/tmp/daemon-dev',
        dbPath: '/tmp/daemon-dev/beecodeai-dev.db',
        buildId: undefined,
        compiled: false,
      }),
    ).not.toThrow()
  })

  it('正式构建写部署根 → 放行', () => {
    expect(() =>
      assertSafeDaemonWriteTargets({
        dataDir: ROOT,
        dbPath: join(ROOT, 'beecodeai-prod.db'),
        buildId: '20261215000000-aaaaaaaaaaaa',
        compiled: true,
      }),
    ).not.toThrow()
  })

  it('错误提示包含三项隔离方式且不再提 DB_PATH', () => {
    const message = daemonWriteGuardMessage(ROOT)
    expect(message).toContain('BEECODEAI_ENV')
    expect(message).toContain('BEECODEAI_DIR')
    expect(message).toContain('PowerShell')
    expect(message).not.toContain('BEECODEAI_DB_PATH')
  })
})
