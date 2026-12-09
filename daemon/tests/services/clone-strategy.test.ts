/**
 * Git clone 策略测试
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { cowCloneArgs, replaceWorkdir } from '../../src/services/clone-strategy'
import { detectCoWSupport } from '../../src/services/cow-support'

vi.hoisted(() => {
  process.env.BEECODEAI_ENV = 'dev'
  process.env.BEECODEAI_DIR = `${process.cwd()}/tmp/vitest-clone-strategy-dir`
})
// cleanup isolated BEECODEAI_DIR
afterAll(() => {
  rmSync(process.env.BEECODEAI_DIR ?? '', { recursive: true, force: true })
})

describe('cowCloneArgs', () => {
  it('uses APFS clonefile on darwin and GNU reflink on linux', () => {
    expect(cowCloneArgs('darwin', '/cache', '/tmp/w')).toEqual([
      '-c',
      '-a',
      '--',
      '/cache/.',
      '/tmp/w',
    ])
    expect(cowCloneArgs('linux', '/cache', '/tmp/w')).toEqual([
      '--reflink=always',
      '-r',
      '/cache/.',
      '/tmp/w',
    ])
  })
})

describe('detectCoWSupport', () => {
  // 注意：detectCoWSupport 的结果是缓存的，测试中无法重置。
  // 完整测试需要在进程启动时执行，这里只验证函数存在且可调用。

  it('返回 boolean 值', async () => {
    const result = await detectCoWSupport()
    expect(typeof result).toBe('boolean')
  })
})

describe('replaceWorkdir', () => {
  const tempBase = mkdtempSync(join(tmpdir(), 'beecodeai-replace-test-'))

  afterEach(() => {
    rmSync(tempBase, { recursive: true, force: true })
  })

  it('空目录替换成功', async () => {
    const src = join(tempBase, 'src')
    const dst = join(tempBase, 'dst')

    // 创建 src 目录和文件
    mkdirSync(src, { recursive: true })
    writeFileSync(join(src, 'test.txt'), 'hello')

    // 创建 dst 空目录
    mkdirSync(dst, { recursive: true })

    await replaceWorkdir(src, dst)

    expect(existsSync(join(dst, 'test.txt'))).toBe(true)
    expect(existsSync(src)).toBe(false)
  })

  it('非空目录替换成功（先删后 rename）', async () => {
    const src = join(tempBase, 'src2')
    const dst = join(tempBase, 'dst2')

    // 创建 src 目录和文件
    mkdirSync(src, { recursive: true })
    writeFileSync(join(src, 'new.txt'), 'new content')

    // 创建 dst 非空目录
    mkdirSync(dst, { recursive: true })
    writeFileSync(join(dst, 'old.txt'), 'old content')

    await replaceWorkdir(src, dst)

    expect(existsSync(join(dst, 'new.txt'))).toBe(true)
    expect(existsSync(join(dst, 'old.txt'))).toBe(false)
    expect(existsSync(src)).toBe(false)
  })

  it('rename 覆盖已存在目录抛 EPERM（Windows）时先移除目标再重试', async () => {
    const src = join(tempBase, 'src3')
    const dst = join(tempBase, 'dst3')

    mkdirSync(src, { recursive: true })
    writeFileSync(join(src, 'win.txt'), 'win')
    mkdirSync(dst, { recursive: true })

    let calls = 0
    const flakyRename: typeof rename = async (a, b) => {
      calls += 1
      if (calls === 1) {
        throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' })
      }
      return rename(a, b)
    }

    await replaceWorkdir(src, dst, { rename: flakyRename })

    expect(calls).toBe(2)
    expect(existsSync(join(dst, 'win.txt'))).toBe(true)
    expect(existsSync(src)).toBe(false)
  })
})
