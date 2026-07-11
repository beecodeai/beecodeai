/**
 * 单元测试 — findClaudeCodePath
 *
 * 通过 mock 查找依赖（which 命令 / 文件系统）测试查找逻辑的三个分支，
 * 不依赖真实环境是否安装 claude（CI 环境通常没有）。
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { findClaudeCodePath } from '../../../src/runtime/claude/path'

vi.mock('node:child_process', () => ({
  execSync: vi.fn(),
  execFile: vi.fn(),
}))
vi.mock('node:fs', () => ({ existsSync: vi.fn() }))

describe('findClaudeCodePath', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('which 命中时返回其路径，且不再检查文件系统', async () => {
    vi.mocked(execFile).mockImplementation((_cmd, _args, cb: any) => {
      cb(null, { stdout: '/usr/local/bin/claude\n', stderr: '' })
    })

    expect(await findClaudeCodePath()).toBe('/usr/local/bin/claude')
    expect(existsSync).not.toHaveBeenCalled()
  })

  it('which 失败但常见安装路径存在时返回该路径', async () => {
    vi.mocked(execFile).mockImplementation((_cmd, _args, cb: any) => {
      cb(new Error('command not found'), { stdout: '', stderr: '' })
    })
    vi.mocked(existsSync).mockImplementation(
      (p) => typeof p === 'string' && p.endsWith('.local/bin/claude'),
    )

    const result = await findClaudeCodePath()
    expect(result).toBeDefined()
    expect(result).toContain('claude')
    expect(result?.startsWith('/')).toBe(true)
  })

  it('都找不到时返回 undefined（让 SDK 使用捆绑版本）', async () => {
    vi.mocked(execFile).mockImplementation((_cmd, _args, cb: any) => {
      cb(new Error('command not found'), { stdout: '', stderr: '' })
    })
    vi.mocked(existsSync).mockReturnValue(false)

    expect(await findClaudeCodePath()).toBeUndefined()
  })
})
