/**
 * resolveSubdir / resolveExistingSubdir / cloneRepo 单元测试
 */
import { execSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  process.env.BEECODEAI_ENV = 'dev'
  process.env.BEECODEAI_DIR = `${process.cwd()}/tmp/vitest-workdir-resolve-dir`
})
// cleanup isolated BEECODEAI_DIR
afterAll(() => {
  rmSync(process.env.BEECODEAI_DIR ?? '', { recursive: true, force: true })
})

import { CACHE_DIR } from '../../src/services/exec-utils'
import { cloneRepo, resolveExistingSubdir, resolveSubdir } from '../../src/services/workdir'

describe('resolveSubdir', () => {
  const cloneRoot = '/home/user/.beecodeai/tasks/task1/workdirs/agent1'

  it('返回 cloneRoot 当 subdirectory 为 null', () => {
    expect(resolveSubdir(cloneRoot, null)).toBe(cloneRoot)
  })

  it('返回 cloneRoot 当 subdirectory 为空字符串', () => {
    expect(resolveSubdir(cloneRoot, '')).toBe(cloneRoot)
  })

  it('返回 cloneRoot 当 subdirectory 为空白', () => {
    expect(resolveSubdir(cloneRoot, '   ')).toBe(cloneRoot)
  })

  it('拼接子目录到 cloneRoot', () => {
    const result = resolveSubdir(cloneRoot, 'daemon')
    expect(result).toBe(join(cloneRoot, 'daemon'))
  })

  it('支持多层子目录', () => {
    const result = resolveSubdir(cloneRoot, 'packages/core')
    expect(result).toBe(join(cloneRoot, 'packages/core'))
  })

  it('去除尾部斜杠', () => {
    const result = resolveSubdir(cloneRoot, 'daemon/')
    expect(result).toBe(join(cloneRoot, 'daemon'))
  })

  it('拒绝绝对路径', () => {
    expect(() => resolveSubdir(cloneRoot, '/etc/passwd')).toThrow('绝对路径')
  })

  it('拒绝包含 .. 的路径', () => {
    expect(() => resolveSubdir(cloneRoot, '../escape')).toThrow('不能包含')
  })

  it('拒绝包含 . 段的路径', () => {
    expect(() => resolveSubdir(cloneRoot, './current')).toThrow('不能包含')
  })

  it('拒绝混合 .. 的路径', () => {
    expect(() => resolveSubdir(cloneRoot, 'foo/../../etc')).toThrow('不能包含')
  })

  it('拒绝解析后逃逸到 cloneRoot 外的路径', () => {
    // 通过符号链接之类的技巧可能绕过简单检查
    // 双重校验确保安全
    expect(() => resolveSubdir(cloneRoot, 'foo/bar/../../..')).toThrow('不能包含')
  })
})

describe('resolveExistingSubdir', () => {
  let tmpDir: string
  let cloneRoot: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'beecodeai-effective-cwd-'))
    cloneRoot = join(tmpDir, 'clone')
    mkdirSync(join(cloneRoot, 'packages', 'core'), { recursive: true })
  })

  afterEach(() => rmSync(tmpDir, { recursive: true, force: true }))

  it('returns an existing directory inside the clone', () => {
    expect(resolveExistingSubdir(cloneRoot, 'packages/core')).toEqual({
      cwd: join(cloneRoot, 'packages', 'core'),
      warning: null,
    })
  })

  it.each([
    '/absolute',
    '.',
    '..',
    './child',
    'child/../escape',
  ])('fails closed and falls back for unsafe lexical path %s', (subdirectory) => {
    const result = resolveExistingSubdir(cloneRoot, subdirectory)
    expect(result.cwd).toBe(cloneRoot)
    expect(result.warning).toContain('已回退到仓库根目录')
  })

  it('falls back when the configured path is missing', () => {
    const result = resolveExistingSubdir(cloneRoot, 'missing')
    expect(result.cwd).toBe(cloneRoot)
    expect(result.warning).toContain('不存在')
  })

  it('falls back when the configured path is a file', () => {
    writeFileSync(join(cloneRoot, 'not-a-directory'), 'content')
    const result = resolveExistingSubdir(cloneRoot, 'not-a-directory')
    expect(result.cwd).toBe(cloneRoot)
    expect(result.warning).toContain('不是目录')
  })

  it('accepts a symlink whose real path remains inside the clone', () => {
    symlinkSync(join(cloneRoot, 'packages', 'core'), join(cloneRoot, 'linked-core'))
    expect(resolveExistingSubdir(cloneRoot, 'linked-core')).toEqual({
      cwd: join(cloneRoot, 'linked-core'),
      warning: null,
    })
  })

  it('falls back when a symlink escapes the clone root', () => {
    const outside = join(tmpDir, 'outside')
    mkdirSync(outside)
    symlinkSync(outside, join(cloneRoot, 'escaped'))
    const result = resolveExistingSubdir(cloneRoot, 'escaped')
    expect(result.cwd).toBe(cloneRoot)
    expect(result.warning).toContain('真实路径超出仓库范围')
  })
})

// cloneRepo URL 变更检测集成测试
describe('cloneRepo URL 变更检测', () => {
  let tmpDir: string
  let workdir: string
  let repo1Path: string
  let repo2Path: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'beecodeai-clone-'))
    workdir = join(tmpDir, 'workdir')

    // 创建两个不同的测试仓库（模拟不同 URL 指向不同内容）
    repo1Path = join(tmpDir, 'repo1')
    mkdirSync(repo1Path, { recursive: true })
    execSync('git init -b main', { cwd: repo1Path })
    execSync('git config user.email test@test.com', { cwd: repo1Path })
    execSync('git config user.name test', { cwd: repo1Path })
    writeFileSync(join(repo1Path, 'README.md'), '# Repo 1')
    execSync('git add README.md', { cwd: repo1Path })
    execSync('git commit -m "init repo1"', { cwd: repo1Path })

    repo2Path = join(tmpDir, 'repo2')
    mkdirSync(repo2Path, { recursive: true })
    execSync('git init -b main', { cwd: repo2Path })
    execSync('git config user.email test@test.com', { cwd: repo2Path })
    execSync('git config user.name test', { cwd: repo2Path })
    writeFileSync(join(repo2Path, 'README.md'), '# Repo 2')
    execSync('git add README.md', { cwd: repo2Path })
    execSync('git commit -m "init repo2"', { cwd: repo2Path })
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
    // 清理 cloneRepo 测试创建的全局缓存（git-cache 按 repoId 索引到 CACHE_DIR）
    rmSync(join(CACHE_DIR, 'repos', 'test-repo'), { recursive: true, force: true })
  })

  it('首次克隆（工作目录不存在）', async () => {
    const repo = { id: 'test-repo', git_url: repo1Path, branch: 'main' }
    const error = await cloneRepo(workdir, repo)
    expect(error).toBeNull()
    expect(existsSync(join(workdir, '.git'))).toBe(true)
    // 验证内容来自 repo1
    const readme = execSync('cat README.md', { cwd: workdir }).toString().trim()
    expect(readme).toBe('# Repo 1')
  })

  it('URL 未变时跳过克隆', async () => {
    const repo = { id: 'test-repo', git_url: repo1Path, branch: 'main' }

    // 首次克隆
    await cloneRepo(workdir, repo)
    expect(existsSync(join(workdir, '.git'))).toBe(true)

    // 修改工作目录中的文件
    writeFileSync(join(workdir, 'CUSTOM'), 'my changes')

    // 再次调用，URL 一致 → 应跳过克隆
    const error = await cloneRepo(workdir, repo)
    expect(error).toBeNull()
    // 自定义文件应保留（没有被重新克隆）
    expect(existsSync(join(workdir, 'CUSTOM'))).toBe(true)
  })

  it('URL 变更时重新克隆（删除旧目录）', async () => {
    const repoOld = { id: 'test-repo', git_url: repo1Path, branch: 'main' }
    const repoNew = { id: 'test-repo', git_url: repo2Path, branch: 'main' }

    // 先用旧 URL 克隆
    await cloneRepo(workdir, repoOld)
    expect(existsSync(join(workdir, '.git'))).toBe(true)

    // 标记旧内容
    writeFileSync(join(workdir, 'OLD_MARKER'), 'old')
    expect(existsSync(join(workdir, 'OLD_MARKER'))).toBe(true)

    // 用新 URL 调用 → 应检测到 URL 变化，删除旧目录重新克隆
    const error = await cloneRepo(workdir, repoNew)
    expect(error).toBeNull()

    // 内容应来自 repo2
    const readme = execSync('cat README.md', { cwd: workdir }).toString().trim()
    expect(readme).toBe('# Repo 2')

    // 旧标记文件应不存在（目录被删除重建）
    expect(existsSync(join(workdir, 'OLD_MARKER'))).toBe(false)
  })

  it('git_url 为 null 时跳过克隆', async () => {
    const repo = { id: 'test-repo', git_url: null, branch: 'main' }
    const error = await cloneRepo(workdir, repo)
    expect(error).toBeNull()
    expect(existsSync(join(workdir, '.git'))).toBe(false)
  })
})
