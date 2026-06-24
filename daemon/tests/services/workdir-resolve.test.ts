/**
 * resolveSubdir / ensureAgentCwd 单元测试
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ensureAgentCwd, resolveSubdir } from '../../src/services/workdir'

describe('resolveSubdir', () => {
  const cloneRoot = '/home/user/.beecodeai/workdirs/agent1/task1'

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

describe('ensureAgentCwd', () => {
  let tmpDir: string
  let cloneRoot: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'beecodeai-cwd-'))
    cloneRoot = join(tmpDir, 'clone')
    mkdirSync(cloneRoot, { recursive: true })
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('返回 agentCwd 当子目录存在', () => {
    const subDir = join(cloneRoot, 'daemon')
    mkdirSync(subDir, { recursive: true })
    const result = ensureAgentCwd(subDir, cloneRoot)
    expect(result.cwd).toBe(subDir)
    expect(result.warning).toBeNull()
  })

  it('返回 cloneRoot 当子目录不存在，附带 warning', () => {
    const subDir = join(cloneRoot, 'nonexistent')
    const result = ensureAgentCwd(subDir, cloneRoot)
    expect(result.cwd).toBe(cloneRoot)
    expect(result.warning).toBeTruthy()
    expect(result.warning).toContain('nonexistent')
    expect(result.warning).toContain('回退到仓库根目录')
  })

  it('agentCwd 等于 cloneRoot 时直接返回（无需检查）', () => {
    const result = ensureAgentCwd(cloneRoot, cloneRoot)
    expect(result.cwd).toBe(cloneRoot)
    expect(result.warning).toBeNull()
  })
})
