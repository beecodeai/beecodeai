import { describe, expect, it, vi } from 'vitest'

const forbiddenModules = [
  '../../../src/runtime/pi/worker-adapter.js',
  '../../../src/runtime/kimicode/worker-adapter.js',
  '../../../src/runtime/deepseekharness/worker-adapter.js',
  '../../../src/runtime/opencode/worker-adapter.js',
  '../../../src/runtime/mimo/worker-adapter.js',
  '../../../src/runtime/goose/worker-adapter.js',
  '../../../src/runtime/qwencode/worker-adapter.js',
  '../../../src/runtime/codebuddy/worker-adapter.js',
  '../../../src/runtime/claude/worker-adapter.js',
  '../../../src/runtime/codex/worker-adapter.js',
  '@anthropic-ai/claude-agent-sdk',
  '@botiverse/kimi-code-sdk',
  '@earendil-works/pi-coding-agent',
  '@opencode-ai/sdk',
  '@opencode/client',
  '@qwen-code/sdk',
  '@tencent-ai/agent-sdk',
  'codex-app-server-client',
]

describe('managed Runtime import boundary', () => {
  it('loads the shared manifest and Daemon factory without evaluating Worker adapters', async () => {
    for (const modulePath of forbiddenModules) {
      vi.doMock(modulePath, () => {
        throw new Error(`forbidden eager module evaluation: ${modulePath}`)
      })
    }

    await expect(import('../../../src/runtime/managed-runtime-manifest')).resolves.toBeDefined()
    await expect(
      import('../../../src/runtime/worker/runtime-worker-factory'),
    ).resolves.toBeDefined()
  })
})
