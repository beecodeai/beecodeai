/**
 * buildAgentSdkOptions sessionId/resume 选择逻辑测试
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../src/runtime/claude/path.js', () => ({
  findClaudeCodePath: vi.fn().mockResolvedValue('/usr/bin/claude'),
}))

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>()
  return {
    ...actual,
    getSessionInfo: vi.fn(),
  }
})

import { getSessionInfo } from '@anthropic-ai/claude-agent-sdk'
import { buildAgentSdkOptions } from '../../../src/runtime/claude/options'

describe('buildAgentSdkOptions sessionId/resume selection', () => {
  beforeEach(() => {
    vi.mocked(getSessionInfo).mockReset()
  })

  it('omits both sessionId and resume when sessionId arg is undefined', async () => {
    const opts = await buildAgentSdkOptions('/tmp/workdir', false)
    expect(opts.sessionId).toBeUndefined()
    expect(opts.resume).toBeUndefined()
  })

  it('uses resume when isResume=true, skipping getSessionInfo', async () => {
    const opts = await buildAgentSdkOptions('/tmp/workdir', true, undefined, undefined, 'uuid-r')
    expect(opts.resume).toBe('uuid-r')
    expect(opts.sessionId).toBeUndefined()
    expect(getSessionInfo).not.toHaveBeenCalled()
  })

  it('uses sessionId when isResume=false, skipping getSessionInfo', async () => {
    const opts = await buildAgentSdkOptions('/tmp/workdir', false, undefined, undefined, 'uuid-n')
    expect(opts.sessionId).toBe('uuid-n')
    expect(opts.resume).toBeUndefined()
    expect(getSessionInfo).not.toHaveBeenCalled()
  })

  describe('overrides guard (defense in depth)', () => {
    it('rejects caller-provided resume in overrides', async () => {
      await expect(
        buildAgentSdkOptions(
          '/tmp/workdir',
          false,
          undefined,
          { resume: 'caller-attempt' },
          'daemon-uuid',
        ),
      ).rejects.toThrow(/resume.*不允许传入|not allowed/i)
    })

    it('rejects caller-provided sessionId in overrides', async () => {
      await expect(
        buildAgentSdkOptions(
          '/tmp/workdir',
          false,
          undefined,
          { sessionId: 488225 },
          'daemon-uuid',
        ),
      ).rejects.toThrow(/sessionId.*不允许传入|not allowed/i)
    })
  })
})
