import { describe, expect, it, vi } from 'vitest'
import { rejectServerRequest } from '../../../src/runtime/codex/server-request'

function makeRequest(method: string, params: unknown = { threadId: 'thread-1' }) {
  return {
    id: 7,
    method,
    params,
    respond: vi.fn().mockResolvedValue(undefined),
    respondError: vi.fn().mockResolvedValue(undefined),
  }
}

describe('rejectServerRequest', () => {
  it.each([
    ['execCommandApproval', { decision: 'denied' }],
    ['applyPatchApproval', { decision: 'denied' }],
    ['item/commandExecution/requestApproval', { decision: 'decline' }],
    ['item/fileChange/requestApproval', { decision: 'decline' }],
    ['item/permissions/requestApproval', { permissions: {}, scope: 'turn' }],
  ])('records and rejects %s without leaving it unanswered', async (method, response) => {
    const request = makeRequest(method)
    const events: unknown[] = []

    await rejectServerRequest(request, (event) => events.push(event))

    expect(request.respond).toHaveBeenCalledWith(response)
    expect(request.respondError).not.toHaveBeenCalled()
    expect(events).toEqual([
      { type: 'server_request', id: 7, method, params: { threadId: 'thread-1' } },
      { type: 'server_request_response', id: 7, method, result: response },
    ])
  })

  it.each([
    'item/tool/requestUserInput',
    'mcpServer/elicitation/request',
    'item/tool/call',
    'future/request',
  ])('fails fast and records unsupported request %s', async (method) => {
    const request = makeRequest(method)
    const events: unknown[] = []

    await rejectServerRequest(request, (event) => events.push(event))

    expect(request.respond).not.toHaveBeenCalled()
    expect(request.respondError).toHaveBeenCalledWith({
      code: -32001,
      message: 'BeeCodeAI daemon does not support interactive app-server requests',
    })
    expect(events).toEqual([
      {
        type: 'server_request',
        id: 7,
        method,
        params: { threadId: 'thread-1' },
      },
      {
        type: 'server_request_response',
        id: 7,
        method,
        error: {
          code: -32001,
          message: 'BeeCodeAI daemon does not support interactive app-server requests',
        },
      },
    ])
  })
})
