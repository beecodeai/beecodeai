/**
 * Goose FS handlers 单元测试
 *
 * 测试 resolveFsPath / handleReadTextFile / handleWriteTextFile：
 * 绝对/相对路径、空文件、缺失文件、line/limit 分页、写后 shell 可读。
 */

import { execSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  handleReadTextFile,
  handleWriteTextFile,
  resolveFsPath,
} from '../../src/runtime/goose/client-connection'

// ─── test helpers ────────────────────────────────────────────────────────

/** 创建临时 workdir */
async function createTempDir(): Promise<string> {
  const dir = join(tmpdir(), `goose-fs-test-${randomUUID()}`)
  await mkdir(dir, { recursive: true })
  return dir
}

/** 在 workdir 中创建测试文件 */
async function createTestFile(
  workdir: string,
  relativePath: string,
  content: string,
): Promise<string> {
  const fullPath = resolve(workdir, relativePath)
  await mkdir(join(fullPath, '..'), { recursive: true })
  await writeFile(fullPath, content, 'utf-8')
  return fullPath
}

// ─── resolveFsPath ───────────────────────────────────────────────────────

describe('resolveFsPath', () => {
  const workdir = '/home/user/project'

  it('绝对路径原样返回', () => {
    expect(resolveFsPath('/etc/hosts', workdir)).toBe('/etc/hosts')
    expect(resolveFsPath('/tmp/foo.txt', workdir)).toBe('/tmp/foo.txt')
  })

  it('相对路径基于 workdir 解析', () => {
    expect(resolveFsPath('src/main.ts', workdir)).toBe('/home/user/project/src/main.ts')
    expect(resolveFsPath('./config.json', workdir)).toBe('/home/user/project/config.json')
  })

  it('空字符串视为 workdir 下的空路径', () => {
    expect(resolveFsPath('', workdir)).toBe('/home/user/project')
  })
})

// ─── handleWriteTextFile + handleReadTextFile ────────────────────────────

describe('handleWriteTextFile / handleReadTextFile', () => {
  let workdir: string

  beforeEach(async () => {
    workdir = await createTempDir()
  })

  afterEach(async () => {
    await rm(workdir, { recursive: true, force: true })
  })

  // ── write ──

  it('写入文件，readTextFile 可读回', async () => {
    const content = 'hello goose\nline 2\nline 3\n'
    const absPath = resolve(workdir, 'test.txt')

    await handleWriteTextFile({ sessionId: 335153, path: absPath, content }, workdir)

    const result = await handleReadTextFile({ sessionId: 335153, path: absPath }, workdir)
    expect(result.content).toBe(content)
  })

  it('相对路径写入', async () => {
    const content = 'relative path works\n'
    await handleWriteTextFile({ sessionId: 335153, path: 'sub/file.txt', content }, workdir)

    const result = await handleReadTextFile({ sessionId: 335153, path: 'sub/file.txt' }, workdir)
    expect(result.content).toBe(content)
  })

  it('写入空内容', async () => {
    const absPath = resolve(workdir, 'empty.txt')
    await handleWriteTextFile({ sessionId: 335153, path: absPath, content: '' }, workdir)

    const result = await handleReadTextFile({ sessionId: 335153, path: absPath }, workdir)
    expect(result.content).toBe('')
  })

  it('自动创建父目录', async () => {
    const absPath = resolve(workdir, 'deep/nested/dir/file.txt')
    await handleWriteTextFile({ sessionId: 335153, path: absPath, content: 'deep' }, workdir)

    const result = await handleReadTextFile({ sessionId: 335153, path: absPath }, workdir)
    expect(result.content).toBe('deep')
  })

  // ── read ──

  it('读取已存在的文件', async () => {
    const content = 'line1\nline2\nline3\nline4\nline5\n'
    const absPath = await createTestFile(workdir, 'readme.txt', content)

    const result = await handleReadTextFile({ sessionId: 335153, path: absPath }, workdir)
    expect(result.content).toBe(content)
  })

  it('读取空文件', async () => {
    const absPath = await createTestFile(workdir, 'empty.txt', '')

    const result = await handleReadTextFile({ sessionId: 335153, path: absPath }, workdir)
    expect(result.content).toBe('')
  })

  it('缺失文件报错', async () => {
    const absPath = resolve(workdir, 'does-not-exist.txt')
    await expect(
      handleReadTextFile({ sessionId: 335153, path: absPath }, workdir),
    ).rejects.toThrow()
  })

  // ── line / limit ──

  it('line 从指定行开始读取', async () => {
    const content = 'a\nb\nc\nd\ne\n'
    const absPath = await createTestFile(workdir, 'lines.txt', content)

    // line=3 → 从第 3 行开始
    const result = await handleReadTextFile({ sessionId: 335153, path: absPath, line: 3 }, workdir)
    expect(result.content).toBe('c\nd\ne\n')
  })

  it('line=1 等价默认值', async () => {
    const content = 'a\nb\nc\n'
    const absPath = await createTestFile(workdir, 'lines.txt', content)

    const r1 = await handleReadTextFile({ sessionId: 335153, path: absPath, line: 1 }, workdir)
    const r2 = await handleReadTextFile({ sessionId: 335153, path: absPath }, workdir)
    expect(r1.content).toBe(r2.content)
  })

  it('line=0 等价 line=1', async () => {
    const content = 'a\nb\nc\n'
    const absPath = await createTestFile(workdir, 'lines.txt', content)

    const r0 = await handleReadTextFile({ sessionId: 335153, path: absPath, line: 0 }, workdir)
    const r1 = await handleReadTextFile({ sessionId: 335153, path: absPath, line: 1 }, workdir)
    expect(r0.content).toBe(r1.content)
  })

  it('line 超出范围返回空', async () => {
    const content = 'a\nb\n'
    const absPath = await createTestFile(workdir, 'short.txt', content)

    const result = await handleReadTextFile(
      { sessionId: 335153, path: absPath, line: 100 },
      workdir,
    )
    expect(result.content).toBe('')
  })

  it('limit 限制最大行数', async () => {
    const content = '1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n'
    const absPath = await createTestFile(workdir, 'numbers.txt', content)

    const result = await handleReadTextFile({ sessionId: 335153, path: absPath, limit: 3 }, workdir)
    const lines = result.content.split('\n')
    // 注意：最后一行可能是空（取决于文件结尾是否有换行）
    expect(lines.length).toBeLessThanOrEqual(4) // 3 lines + trailing newline split
    expect(result.content).toBe('1\n2\n3\n')
  })

  it('line + limit 组合', async () => {
    const content = 'a\nb\nc\nd\ne\nf\n'
    const absPath = await createTestFile(workdir, 'letters.txt', content)

    const result = await handleReadTextFile(
      { sessionId: 335153, path: absPath, line: 2, limit: 2 },
      workdir,
    )
    expect(result.content).toBe('b\nc\n')
  })

  it('limit=0 返回空字符串', async () => {
    const content = 'a\nb\nc\n'
    const absPath = await createTestFile(workdir, 'abc.txt', content)

    const result = await handleReadTextFile({ sessionId: 335153, path: absPath, limit: 0 }, workdir)
    expect(result.content).toBe('')
  })

  it('空文件 + limit 返回空字符串', async () => {
    const absPath = await createTestFile(workdir, 'empty-limit.txt', '')

    const result = await handleReadTextFile({ sessionId: 335153, path: absPath, limit: 1 }, workdir)
    expect(result.content).toBe('')
  })

  it('无末尾换行文件分页不额外添加换行', async () => {
    // 文件末尾无 \n：'a\nb'（2 行，第 2 行末尾无换行）
    const content = 'a\nb'
    const absPath = await createTestFile(workdir, 'no-trailing.txt', content)

    const r2 = await handleReadTextFile(
      { sessionId: 335153, path: absPath, line: 2, limit: 1 },
      workdir,
    )
    expect(r2.content).toBe('b')
  })

  // ── shell 验证 ──

  it('写后 cat 可读', async () => {
    const absPath = resolve(workdir, 'shell-test.txt')
    const content = 'written by goose fs handler\n'
    await handleWriteTextFile({ sessionId: 335153, path: absPath, content }, workdir)

    const actual = execSync(`cat ${absPath}`, { encoding: 'utf-8' })
    expect(actual).toBe(content)
  })

  it('写后 node fs 可读', async () => {
    const absPath = resolve(workdir, 'fs-test.txt')
    const content = 'verified by node fs\n'
    await handleWriteTextFile({ sessionId: 335153, path: absPath, content }, workdir)

    const actual = await readFile(absPath, 'utf-8')
    expect(actual).toBe(content)
  })
})
