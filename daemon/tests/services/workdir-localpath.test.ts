/**
 * expandTilde + prepareLocalPath 单元测试
 *
 * 覆盖 local_path 类型 Repo 的路径解析、安全校验和目录自动创建。
 */
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
// prepareLocalPath 内部依赖 statSync/mkdirSync/existsSync，
// 直接导入测试（不 mock，使用真实文件系统）
import { expandTilde, prepareLocalPath } from '../../src/services/workdir'

describe('expandTilde', () => {
  it('~ → homedir()', () => {
    expect(expandTilde('~')).toBe(homedir())
  })

  it('~/foo → join(homedir(), "foo")', () => {
    expect(expandTilde(`~${sep}foo`)).toBe(join(homedir(), 'foo'))
  })

  it('~/foo/bar → nested path under home', () => {
    expect(expandTilde(`~${sep}foo${sep}bar`)).toBe(join(homedir(), 'foo', 'bar'))
  })

  it('/abs/path → unchanged', () => {
    expect(expandTilde('/abs/path')).toBe('/abs/path')
  })

  it('relative/path → unchanged (no ~)', () => {
    expect(expandTilde('relative/path')).toBe('relative/path')
  })

  it('~user format → not expanded (unsupported)', () => {
    expect(expandTilde('~otheruser')).toBe('~otheruser')
  })
})

describe('prepareLocalPath', () => {
  const testDir = join(homedir(), '.beecodeai-test-localpath')

  beforeEach(() => {
    // 清理可能残留的测试目录
    try {
      rmSync(testDir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  })

  afterEach(() => {
    try {
      rmSync(testDir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  })

  describe('valid paths', () => {
    it('returns expanded path for existing directory', () => {
      mkdirSync(testDir, { recursive: true })
      const result = prepareLocalPath(testDir)
      expect(result.error).toBeNull()
      expect(result.workdir).toBe(testDir)
    })

    it('auto-creates directory when it does not exist', () => {
      const subDir = join(testDir, 'new-subdir')
      expect(existsSync(subDir)).toBe(false)
      const result = prepareLocalPath(subDir)
      expect(result.error).toBeNull()
      expect(result.workdir).toBe(subDir)
      expect(existsSync(subDir)).toBe(true)
    })

    it('expands ~ to home directory', () => {
      const homePath = join(homedir(), '.beecodeai-test-localpath-tilde')
      try {
        mkdirSync(homePath, { recursive: true })
        const result = prepareLocalPath(`~${sep}.beecodeai-test-localpath-tilde`)
        expect(result.error).toBeNull()
        expect(result.workdir).toBe(homePath)
      } finally {
        try {
          rmSync(homePath, { recursive: true, force: true })
        } catch {
          // ignore
        }
      }
    })
  })

  describe('path validation', () => {
    it('rejects relative path (no ~ and not absolute)', () => {
      const result = prepareLocalPath('relative/path')
      expect(result.error).not.toBeNull()
      expect(result.error).toContain('必须为绝对路径')
    })

    it('rejects path that resolves to non-directory file', () => {
      mkdirSync(testDir, { recursive: true })
      const filePath = join(testDir, 'test-file.txt')
      const { writeFileSync } = require('node:fs')
      writeFileSync(filePath, 'hello')
      const result = prepareLocalPath(filePath)
      expect(result.error).not.toBeNull()
      expect(result.error).toContain('是一个文件而非目录')
    })
  })

  describe('path traversal protection', () => {
    it('normalizes .. segments away', () => {
      mkdirSync(testDir, { recursive: true })
      const subDir = join(testDir, 'real-dir')
      mkdirSync(subDir, { recursive: true })
      // /path/testDir/real-dir/../real-dir → normalized to /path/testDir/real-dir
      const trickyPath = join(testDir, 'real-dir', '..', 'real-dir')
      const result = prepareLocalPath(trickyPath)
      expect(result.error).toBeNull()
      // 规范化后应该等于 subDir（不存在 .. 段）
      expect(result.workdir).toBe(subDir)
    })

    it('normalizes . segments', () => {
      mkdirSync(testDir, { recursive: true })
      const trickyPath = join(testDir, '.', '.')
      const result = prepareLocalPath(trickyPath)
      expect(result.error).toBeNull()
      expect(result.workdir).toBe(testDir)
    })
  })
})
