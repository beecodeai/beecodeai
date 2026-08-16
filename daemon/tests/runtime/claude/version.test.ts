import { execFile } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'

vi.mock('node:child_process', () => ({ execFile: vi.fn() }))
vi.mock('../../../src/runtime/claude/path.js', () => ({
  findClaudeCodePath: vi.fn().mockResolvedValue('/usr/bin/claude'),
}))

import { getClaudeVersion } from '../../../src/runtime/claude/version'

describe('getClaudeVersion', () => {
  it('reports the external Claude Code product version', async () => {
    vi.mocked(execFile).mockImplementation((_command, _args, callback: any) => {
      callback(null, { stdout: '2.1.0 (Claude Code)\n', stderr: '' })
    })

    await expect(getClaudeVersion()).resolves.toBe('2.1.0 (Claude Code)')
  })
})
