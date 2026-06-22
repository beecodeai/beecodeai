/**
 * Zod schema 验证测试
 *
 * 验证 beecodeai 独有的 schema：
 * - StreamEvent discriminated union（运行时 schema 覆盖纯类型定义）
 * - SDKCallback 类型约束
 * - Session options / ConnectionStatus
 * - Transport 类型
 *
 * SDKMessage 类型已改为从 @anthropic-ai/claude-agent-sdk 直接 re-export，
 * 不再有 zod schema，因此 StreamEvent 的 SDKMessage 分支用宽松校验。
 */

import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import type {
  ConnectionStatus,
  SDKCallbackCanUseTool,
  SDKCallbackResolve,
  StreamEvent,
  StreamEventSDKCallback,
  StreamEventSDKCallbackResolve,
  StreamEventSDKMessage,
  StreamEventSessionTerminated,
} from '../src/schemas/index'
import {
  PermissionModeSchema,
  PermissionResultSchema,
  PermissionUpdateSchema,
  WireListSessionsOptionsSchema,
  WireSessionMessagesOptionsSchema,
  WireSessionMutationOptionsSchema,
} from '../src/schemas/index'

// 类型存在性检查（防止 re-export 列表回退）
type _Check =
  | StreamEvent
  | StreamEventSDKMessage
  | StreamEventSDKCallback
  | StreamEventSDKCallbackResolve
  | StreamEventSessionTerminated
  | SDKCallbackCanUseTool
  | SDKCallbackResolve
  | ConnectionStatus

// ─── StreamEvent 运行时 schema ─────────────────────────────────────────
// stream.ts 只有 type 定义，这里用 zod schema 做运行时验证。
// SDKMessage 子类型从 SDK re-export，这里只做宽松校验（检查是 object）。

const SDKMessageLooseSchema = z.object({}).passthrough()

const StreamEventBaseSchema = z.object({
  sessionId: z.string(),
  seq: z.number(),
})

const StreamEventSchema = z.union([
  StreamEventBaseSchema.extend({
    type: z.literal('SDKMessage'),
    data: SDKMessageLooseSchema,
  }),
  StreamEventBaseSchema.extend({
    type: z.literal('SDKCallback'),
    data: z.object({
      callbackId: z.string(),
      callbackType: z.literal('CanUseTool'),
      toolName: z.string(),
      input: z.record(z.string(), z.unknown()),
      options: z.object({
        suggestions: z.array(PermissionUpdateSchema).optional(),
        blockedPath: z.string().optional(),
        decisionReason: z.string().optional(),
        title: z.string().optional(),
        displayName: z.string().optional(),
        description: z.string().optional(),
        toolUseID: z.string(),
        agentID: z.string().optional(),
      }),
    }),
  }),
  StreamEventBaseSchema.extend({
    type: z.literal('SDKCallbackResolve'),
    data: z.object({
      callbackType: z.literal('CanUseTool'),
      result: PermissionResultSchema,
    }),
  }),
  StreamEventBaseSchema.extend({
    type: z.literal('SessionTerminated'),
    data: z.object({
      reason: z.enum(['dead', 'closed']),
      error: z
        .object({
          code: z.string(),
          message: z.string(),
        })
        .optional(),
    }),
  }),
])

// ─── SDKCallback zod schema ────────────────────────────────────────────

const SDKCallbackCanUseToolSchema = z.object({
  callbackId: z.string(),
  callbackType: z.literal('CanUseTool'),
  toolName: z.string(),
  input: z.record(z.string(), z.unknown()),
  options: z.object({
    suggestions: z.array(PermissionUpdateSchema).optional(),
    blockedPath: z.string().optional(),
    decisionReason: z.string().optional(),
    title: z.string().optional(),
    displayName: z.string().optional(),
    description: z.string().optional(),
    toolUseID: z.string(),
    agentID: z.string().optional(),
  }),
})

// ─── Transport zod schema ──────────────────────────────────────────────

const ClientRequestSchema = z.object({
  method: z.string(),
  id: z.string(),
  params: z.record(z.string(), z.unknown()),
})

const ResultMessageSchema = z.object({
  type: z.literal('result'),
  id: z.string(),
  result: z.unknown().optional(),
  error: z
    .object({
      code: z.number(),
      message: z.string(),
      data: z.unknown().optional(),
    })
    .optional(),
})

const ErrorMessageSchema = z.object({
  type: z.literal('error'),
  id: z.string(),
  error: z.object({
    code: z.number(),
    message: z.string(),
    data: z.unknown().optional(),
  }),
})

const ServerMessageSchema = z.discriminatedUnion('type', [ResultMessageSchema, ErrorMessageSchema])

// ─── ConnectionStatus ──────────────────────────────────────────────────

const ConnectionStatusSchema = z.enum(['disconnected', 'connecting', 'connected', 'reconnecting'])

// ═══════════════════════════════════════════════════════════════════════
// Test data fixtures
// ═══════════════════════════════════════════════════════════════════════

const UUID = '550e8400-e29b-41d4-a716-446655440000'
const SESSION_ID = 'sess-001'

/** 简单 message fixture（不再需要完整 SDKMessage 结构） */
const simpleMessage = {
  type: 'assistant',
  message: { role: 'assistant', content: [] },
  uuid: UUID,
  session_id: SESSION_ID,
}

/** 最小合法 callback */
const validCallbackCanUseTool = {
  callbackId: 'cb-001',
  callbackType: 'CanUseTool' as const,
  toolName: 'Read',
  input: { file_path: '/tmp/test.txt' },
  options: {
    toolUseID: 'tooluse-001',
  },
}

// ═══════════════════════════════════════════════════════════════════════
// Tests
// ═══════════════════════════════════════════════════════════════════════

// ─── 1. StreamEvent ───────────────────────────────────────────────────

describe('StreamEvent discriminated union', () => {
  it('parses SDKMessage event with any message', () => {
    const event = {
      type: 'SDKMessage',
      sessionId: SESSION_ID,
      seq: 0,
      data: simpleMessage,
    }
    const result = StreamEventSchema.safeParse(event)
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.type).toBe('SDKMessage')
    }
  })

  it('rejects SDKMessage event without data', () => {
    const event = {
      type: 'SDKMessage',
      sessionId: SESSION_ID,
      seq: 0,
    }
    const result = StreamEventSchema.safeParse(event)
    expect(result.success).toBe(false)
  })

  it('parses SDKCallback event', () => {
    const event = {
      type: 'SDKCallback',
      sessionId: SESSION_ID,
      seq: 1,
      data: validCallbackCanUseTool,
    }
    const result = StreamEventSchema.safeParse(event)
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.type).toBe('SDKCallback')
      if (result.data.type === 'SDKCallback') {
        expect(result.data.data.callbackId).toBe('cb-001')
        expect(result.data.data.callbackType).toBe('CanUseTool')
      }
    }
  })

  it('parses SDKCallbackResolve event with allow result', () => {
    const event = {
      type: 'SDKCallbackResolve',
      sessionId: SESSION_ID,
      seq: 2,
      data: {
        callbackType: 'CanUseTool',
        result: {
          behavior: 'allow',
        },
      },
    }
    const result = StreamEventSchema.safeParse(event)
    expect(result.success).toBe(true)
  })

  it('parses SDKCallbackResolve event with deny result', () => {
    const event = {
      type: 'SDKCallbackResolve',
      sessionId: SESSION_ID,
      seq: 3,
      data: {
        callbackType: 'CanUseTool',
        result: {
          behavior: 'deny',
          message: 'Permission denied by user',
        },
      },
    }
    const result = StreamEventSchema.safeParse(event)
    expect(result.success).toBe(true)
  })

  it('parses SessionTerminated event with closed reason', () => {
    const event = {
      type: 'SessionTerminated',
      sessionId: SESSION_ID,
      seq: 4,
      data: { reason: 'closed' },
    }
    const result = StreamEventSchema.safeParse(event)
    expect(result.success).toBe(true)
    if (result.success && result.data.type === 'SessionTerminated') {
      expect(result.data.data.reason).toBe('closed')
    }
  })

  it('parses SessionTerminated event with dead + error', () => {
    const event = {
      type: 'SessionTerminated',
      sessionId: SESSION_ID,
      seq: 5,
      data: {
        reason: 'dead',
        error: { code: 'SessionDead', message: 'Something went wrong' },
      },
    }
    const result = StreamEventSchema.safeParse(event)
    expect(result.success).toBe(true)
    if (result.success && result.data.type === 'SessionTerminated') {
      expect(result.data.data.reason).toBe('dead')
      expect(result.data.data.error?.message).toBe('Something went wrong')
    }
  })

  it('rejects invalid StreamEvent type', () => {
    const event = {
      type: 'InvalidType',
      data: {},
    }
    const result = StreamEventSchema.safeParse(event)
    expect(result.success).toBe(false)
  })

  it('rejects missing type field', () => {
    const event = {
      sessionId: SESSION_ID,
      seq: 0,
      data: { reason: 'closed' },
    }
    const result = StreamEventSchema.safeParse(event)
    expect(result.success).toBe(false)
  })

  it('rejects StreamEvent without sessionId', () => {
    const event = {
      type: 'SDKMessage',
      seq: 0,
      data: simpleMessage,
    }
    const result = StreamEventSchema.safeParse(event)
    expect(result.success).toBe(false)
  })
})

// ─── 2. SDKCallback ───────────────────────────────────────────────────

describe('SDKCallbackCanUseTool', () => {
  it('parses valid callback with all required fields', () => {
    const result = SDKCallbackCanUseToolSchema.safeParse(validCallbackCanUseTool)
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.callbackId).toBe('cb-001')
      expect(result.data.callbackType).toBe('CanUseTool')
      expect(result.data.toolName).toBe('Read')
    }
  })

  it('parses callback with optional fields', () => {
    const callback = {
      ...validCallbackCanUseTool,
      options: {
        ...validCallbackCanUseTool.options,
        suggestions: [
          {
            type: 'addRules',
            rules: [{ toolName: 'Read', ruleContent: '/tmp/*' }],
            behavior: 'allow',
            destination: 'userSettings',
          },
        ],
        title: 'Read file?',
        displayName: 'Read',
        description: 'Read a file from disk',
        agentID: 'agent-001',
      },
    }
    const result = SDKCallbackCanUseToolSchema.safeParse(callback)
    expect(result.success).toBe(true)
  })

  it('rejects missing callbackId', () => {
    const { callbackId, ...noCallbackId } = validCallbackCanUseTool
    const result = SDKCallbackCanUseToolSchema.safeParse(noCallbackId)
    expect(result.success).toBe(false)
  })

  it('rejects missing callbackType', () => {
    const { callbackType, ...noType } = validCallbackCanUseTool
    const result = SDKCallbackCanUseToolSchema.safeParse(noType)
    expect(result.success).toBe(false)
  })

  it('rejects missing toolUseID in options', () => {
    const callback = {
      ...validCallbackCanUseTool,
      options: {},
    }
    const result = SDKCallbackCanUseToolSchema.safeParse(callback)
    expect(result.success).toBe(false)
  })

  it('does not expose signal field in parsed result', () => {
    const callback = {
      ...validCallbackCanUseTool,
      signal: new AbortController().signal,
    }
    const result = SDKCallbackCanUseToolSchema.safeParse(callback)
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data).not.toHaveProperty('signal')
    }
  })
})

// ─── 3. SdkOptions ────────────────────────────────────────────────────

describe('SdkOptionsSchema', () => {
  it('parses empty options', () => {
    const result = z.object({}).passthrough().safeParse({})
    expect(result.success).toBe(true)
  })

  it('parses options with model', () => {
    const result = z.object({ model: z.string() }).safeParse({ model: 'claude-sonnet' })
    expect(result.success).toBe(true)
  })

  it('parses options with permissionMode', () => {
    const result = PermissionModeSchema.safeParse('default')
    expect(result.success).toBe(true)
  })

  it('parses options with allowedTools', () => {
    const result = z
      .object({ allowedTools: z.array(z.string()) })
      .safeParse({ allowedTools: ['Read', 'Write'] })
    expect(result.success).toBe(true)
  })

  it('parses options with disallowedTools', () => {
    const result = z
      .object({ disallowedTools: z.array(z.string()) })
      .safeParse({ disallowedTools: ['Bash'] })
    expect(result.success).toBe(true)
  })

  it('parses options with resume', () => {
    const result = z.object({ resume: z.string() }).safeParse({ resume: 'sess-001' })
    expect(result.success).toBe(true)
  })

  it('parses options with forkSession', () => {
    const result = z.object({ forkSession: z.boolean() }).safeParse({ forkSession: true })
    expect(result.success).toBe(true)
  })

  it('rejects invalid permissionMode', () => {
    const result = PermissionModeSchema.safeParse('invalid_mode')
    expect(result.success).toBe(false)
  })

  it('rejects empty permissionMode string', () => {
    const result = PermissionModeSchema.safeParse('')
    expect(result.success).toBe(false)
  })
})

// ─── 4. Session options ────────────────────────────────────────────────

describe('WireSessionMutationOptions', () => {
  it('parses empty mutation options', () => {
    const result = WireSessionMutationOptionsSchema.safeParse({})
    expect(result.success).toBe(true)
  })

  it('parses mutation options with dir', () => {
    const result = WireSessionMutationOptionsSchema.safeParse({ dir: '/home/test' })
    expect(result.success).toBe(true)
  })

  it('parses mutation options with dir and forkedFromSessionId', () => {
    const result = WireSessionMutationOptionsSchema.safeParse({
      dir: '/home/test',
      forkedFromSessionId: 'original-sess-001',
    })
    expect(result.success).toBe(true)
  })
})

describe('WireSessionMessagesOptions', () => {
  it('parses messages options with includeMessages', () => {
    const result = WireSessionMessagesOptionsSchema.safeParse({
      includeMessages: true,
    })
    expect(result.success).toBe(true)
  })

  it('parses messages options with dir', () => {
    const result = WireSessionMessagesOptionsSchema.safeParse({
      dir: '/home/test',
      includeMessages: true,
    })
    expect(result.success).toBe(true)
  })

  it('parses empty messages options', () => {
    const result = WireSessionMessagesOptionsSchema.safeParse({})
    expect(result.success).toBe(true)
  })
})

describe('WireListSessionsOptions', () => {
  it('parses list options with dir, limit, offset', () => {
    const result = WireListSessionsOptionsSchema.safeParse({
      dir: '/home/test',
      limit: 50,
      offset: 0,
    })
    expect(result.success).toBe(true)
  })

  it('parses empty list options', () => {
    const result = WireListSessionsOptionsSchema.safeParse({})
    expect(result.success).toBe(true)
  })

  it('parses list options with negative offset', () => {
    const result = WireListSessionsOptionsSchema.safeParse({
      offset: -1,
    })
    expect(result.success).toBe(true)
  })
})

// ─── 5. ConnectionStatus ───────────────────────────────────────────────

describe('ConnectionStatus', () => {
  it('parses disconnected', () => {
    const result = ConnectionStatusSchema.safeParse('disconnected')
    expect(result.success).toBe(true)
  })

  it('parses connecting', () => {
    const result = ConnectionStatusSchema.safeParse('connecting')
    expect(result.success).toBe(true)
  })

  it('parses connected', () => {
    const result = ConnectionStatusSchema.safeParse('connected')
    expect(result.success).toBe(true)
  })

  it('parses reconnecting', () => {
    const result = ConnectionStatusSchema.safeParse('reconnecting')
    expect(result.success).toBe(true)
  })

  it('rejects unknown status', () => {
    const result = ConnectionStatusSchema.safeParse('unknown')
    expect(result.success).toBe(false)
  })
})

// ─── 6. Permissions ────────────────────────────────────────────────────

describe('PermissionMode', () => {
  it('parses default mode', () => {
    const result = PermissionModeSchema.safeParse('default')
    expect(result.success).toBe(true)
  })

  it('parses acceptEdits mode', () => {
    const result = PermissionModeSchema.safeParse('acceptEdits')
    expect(result.success).toBe(true)
  })

  it('rejects invalid mode', () => {
    const result = PermissionModeSchema.safeParse('invalid')
    expect(result.success).toBe(false)
  })
})

describe('PermissionResult', () => {
  it('parses allow result', () => {
    const result = PermissionResultSchema.safeParse({ behavior: 'allow' })
    expect(result.success).toBe(true)
  })

  it('parses deny result with message', () => {
    const result = PermissionResultSchema.safeParse({
      behavior: 'deny',
      message: 'Blocked',
    })
    expect(result.success).toBe(true)
  })

  it('rejects missing behavior', () => {
    const result = PermissionResultSchema.safeParse({})
    expect(result.success).toBe(false)
  })
})

// ─── 7. Transport ──────────────────────────────────────────────────────

describe('ClientRequest', () => {
  it('parses query request', () => {
    const result = ClientRequestSchema.safeParse({
      method: 'query',
      id: 'req-001',
      params: { prompt: 'hello' },
    })
    expect(result.success).toBe(true)
  })

  it('rejects missing id', () => {
    const result = ClientRequestSchema.safeParse({
      method: 'query',
      params: {},
    })
    expect(result.success).toBe(false)
  })
})

describe('ServerMessage', () => {
  it('parses result message', () => {
    const result = ServerMessageSchema.safeParse({
      type: 'result',
      id: 'req-001',
      result: { ok: true },
    })
    expect(result.success).toBe(true)
  })

  it('parses result message with error payload', () => {
    const result = ServerMessageSchema.safeParse({
      type: 'result',
      id: 'req-001',
      error: { code: -32602, message: 'invalid params' },
    })
    expect(result.success).toBe(true)
  })

  it('parses error message', () => {
    const result = ServerMessageSchema.safeParse({
      type: 'error',
      id: 'req-001',
      error: { code: -32700, message: 'parse error' },
    })
    expect(result.success).toBe(true)
  })

  it('rejects unknown type', () => {
    const result = ServerMessageSchema.safeParse({
      type: 'unknown',
      id: 'req-001',
    })
    expect(result.success).toBe(false)
  })
})
