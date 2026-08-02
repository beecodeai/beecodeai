import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/handlers/task-event.js', () => ({
  handleTaskEvent: vi.fn().mockResolvedValue(undefined),
}))

import { handleTaskEvent } from '../../src/handlers/task-event'
import {
  buildMessageDeliveryInput,
  deliverMessageToExternalAgents,
  runMessageDeliveryScript,
} from '../../src/services/message-delivery'

beforeEach(() => {
  vi.clearAllMocks()
})

describe('buildMessageDeliveryInput', () => {
  it('maps the committed comment and task to the public script input', () => {
    const message = buildMessageDeliveryInput(
      {
        id: 42,
        task_id: 'repo1_7',
        type: 'comment',
        author_id: 'agent-a',
        author_type: 'agent',
        author_task_id: 'repo1_7',
        created_at: Date.parse('2026-08-02T10:05:38.055Z'),
        content: '[@external](mention://agent/external) raw content',
      },
      {
        id: 'repo1_7',
        title: 'External delivery',
        repo_id: 'repo1',
      },
    )

    expect(message).toEqual({
      id: 42,
      content: '[@external](mention://agent/external) raw content',
      createdAt: '2026-08-02T10:05:38.055Z',
      taskId: 'repo1_7',
      taskTitle: 'External delivery',
      repoId: 'repo1',
      authorId: 'agent-a',
    })
  })
})

describe('runMessageDeliveryScript', () => {
  const message = {
    id: 1,
    content: 'hello',
    createdAt: '2026-08-02T10:05:38.055Z',
    taskId: 'repo1_1',
    taskTitle: 'Test',
    repoId: 'repo1',
    authorId: 'agent-a',
  }

  it('provides one global message variable and supports top-level await', async () => {
    await expect(
      runMessageDeliveryScript(
        `
          await Promise.resolve()
          if (message.content !== 'hello') throw new Error('wrong content')
          if (typeof Message !== 'undefined') throw new Error('unexpected Message global')
        `,
        message,
      ),
    ).resolves.toBeUndefined()
  })

  it('rejects with the script error', async () => {
    await expect(
      runMessageDeliveryScript(`throw new Error('webhook failed')`, message),
    ).rejects.toThrow('webhook failed')
  })

  it('rejects an asynchronous script failure', async () => {
    await expect(
      runMessageDeliveryScript(`await Promise.reject(new Error('async webhook failed'))`, message),
    ).rejects.toThrow('async webhook failed')
  })

  it('terminates a script that exceeds its timeout', async () => {
    await expect(runMessageDeliveryScript(`while (true) {}`, message, 100)).rejects.toThrow(
      '消息投递脚本执行超过 0.1 秒',
    )
  })

  it('rejects immediately when the worker exits before reporting a result', async () => {
    await expect(runMessageDeliveryScript(`process.exit(0)`, message)).rejects.toThrow(
      '消息投递 Worker 提前退出 (0)',
    )
  })
})

describe('deliverMessageToExternalAgents', () => {
  it('writes a non-waking system comment when delivery fails', async () => {
    deliverMessageToExternalAgents(
      {
        id: 42,
        task_id: 'repo1_7',
        author_id: 'agent-a',
        created_at: Date.parse('2026-08-02T10:05:38.055Z'),
        content: 'raw content',
      },
      { id: 'repo1_7', title: 'External delivery', repo_id: 'repo1' },
      [{ id: 'external-reviewer', message_delivery_script: `throw new Error('webhook failed')` }],
      'test',
    )

    await vi.waitFor(() => {
      expect(handleTaskEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          task_id: 'repo1_7',
          author_type: 'system',
          content: expect.stringContaining('external-reviewer'),
        }),
        { wakeAgents: false },
      )
    })
    expect(handleTaskEvent).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('webhook failed') }),
      { wakeAgents: false },
    )
  })
})
