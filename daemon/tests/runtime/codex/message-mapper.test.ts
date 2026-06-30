/**
 * App Server ThreadItem → RuntimeMessage 转换测试
 *
 * 基于 codex-app-server-client 的 app-server 协议类型（camelCase）。
 * 只断言消息类型和结构，不断言 AI 回复内容。
 */

import { describe, expect, it } from 'vitest'
import {
  type AppServerThreadItem,
  convertThreadItem,
} from '../../../src/runtime/codex/message-mapper'
import type { RuntimeMessage } from '../../../src/runtime/types'
import { toSDKMessage } from '../../../src/runtime/types'

// ─── helpers ────────────────────────────────────────────────────────

function makeUserMsg(id: string, text: string): AppServerThreadItem {
  return {
    type: 'userMessage',
    id,
    content: [{ type: 'text', text }],
  }
}

function makeAgentMsg(id: string, text: string): AppServerThreadItem {
  return { type: 'agentMessage', id, text }
}

function makeReasoning(id: string, content: string[], summary: string[] = []): AppServerThreadItem {
  return { type: 'reasoning', id, summary, content }
}

function makeCommand(
  id: string,
  command: string,
  aggregatedOutput: string | null,
  exitCode: number | null,
  status: string,
): AppServerThreadItem {
  return {
    type: 'commandExecution',
    id,
    command,
    aggregatedOutput,
    exitCode,
    status,
  }
}

function makeFileChange(
  id: string,
  changes: Array<{ path: string; kind: string; diff: string }>,
  status: string,
): AppServerThreadItem {
  return { type: 'fileChange', id, changes, status }
}

function makeMcpCall(
  id: string,
  server: string,
  tool: string,
  args: unknown,
  status: string,
  result?: { content: { type: string; text?: string }[] } | null,
  error?: { message: string } | null,
): AppServerThreadItem {
  return {
    type: 'mcpToolCall',
    id,
    server,
    tool,
    arguments: args,
    status,
    result: result ?? null,
    error: error ?? null,
  }
}

function makeWebSearch(id: string, query: string): AppServerThreadItem {
  return { type: 'webSearch', id, query, action: null }
}

function makePlan(id: string, text: string): AppServerThreadItem {
  return { type: 'plan', id, text }
}

// ─── helper：从 RuntimeMessage[] 提取最终文本 ───────────────────────

function collectText(msgs: RuntimeMessage[]): string {
  return msgs
    .filter((m) => m.type === 'text')
    .map((m) => (m as { content: string }).content)
    .join('\n')
}

// ─── tests ──────────────────────────────────────────────────────────

describe('convertThreadItem (app-server ThreadItem)', () => {
  // ── userMessage ────────────────────────────────────────────────

  it('maps userMessage to user_text', () => {
    const item = makeUserMsg('u1', 'Hello Codex')
    const msgs = convertThreadItem(item)
    expect(msgs).toHaveLength(1)
    expect(msgs[0]!.type).toBe('user_text')
    expect((msgs[0] as { content: string }).content).toBe('Hello Codex')
  })

  it('concatenates multiple text blocks in userMessage', () => {
    const item: AppServerThreadItem = {
      type: 'userMessage',
      id: 'u2',
      content: [
        { type: 'text', text: 'Part 1' },
        { type: 'text', text: 'Part 2' },
      ],
    }
    const msgs = convertThreadItem(item)
    expect((msgs[0] as { content: string }).content).toBe('Part 1\nPart 2')
  })

  it('ignores non-text content in userMessage', () => {
    const item: AppServerThreadItem = {
      type: 'userMessage',
      id: 'u3',
      content: [{ type: 'text', text: 'good' }, { type: 'image' }],
    }
    const msgs = convertThreadItem(item)
    expect((msgs[0] as { content: string }).content).toBe('good')
  })

  // ── agentMessage ───────────────────────────────────────────────

  it('maps agentMessage to text', () => {
    const item = makeAgentMsg('a1', 'I will help')
    const msgs = convertThreadItem(item)
    expect(msgs).toHaveLength(1)
    expect(msgs[0]!.type).toBe('text')
    expect(collectText(msgs)).toBe('I will help')
  })

  // ── reasoning ──────────────────────────────────────────────────

  it('maps reasoning to thinking (content)', () => {
    const item = makeReasoning('r1', ['Let me think...'])
    const msgs = convertThreadItem(item)
    expect(msgs).toHaveLength(1)
    expect(msgs[0]!.type).toBe('thinking')
    expect((msgs[0] as { content: string }).content).toContain('Let me think')
  })

  it('falls back to summary when content is empty', () => {
    const item = makeReasoning('r2', [], ['Summary only'])
    const msgs = convertThreadItem(item)
    expect(msgs).toHaveLength(1)
    expect(msgs[0]!.type).toBe('thinking')
    expect((msgs[0] as { content: string }).content).toBe('Summary only')
  })

  // ── commandExecution ───────────────────────────────────────────

  it('maps commandExecution to tool_use + tool_result', () => {
    const item = makeCommand('c1', 'ls -la', 'file1\nfile2', 0, 'completed')
    const msgs = convertThreadItem(item)
    expect(msgs).toHaveLength(2)
    expect(msgs[0]!.type).toBe('tool_use')
    expect((msgs[0] as { name: string }).name).toBe('Bash')
    expect(msgs[1]!.type).toBe('tool_result')
    expect((msgs[1] as { is_error: boolean }).is_error).toBe(false)
  })

  it('marks commandExecution as error on failed status', () => {
    const item = makeCommand('c2', 'bad-cmd', '', 1, 'failed')
    const msgs = convertThreadItem(item)
    expect((msgs[1] as { is_error: boolean }).is_error).toBe(true)
  })

  it('marks commandExecution as error on non-zero exit', () => {
    const item = makeCommand('c3', 'bad-cmd', 'err', 1, 'completed')
    const msgs = convertThreadItem(item)
    expect((msgs[1] as { is_error: boolean }).is_error).toBe(true)
  })

  it('handles null aggregatedOutput gracefully', () => {
    const item = makeCommand('c4', 'cmd', null, 0, 'completed')
    const msgs = convertThreadItem(item)
    expect((msgs[1] as { content: string }).content).toBe('')
  })

  // ── fileChange (app-server 有 diff) ────────────────────────────

  it('maps fileChange to system message with diff', () => {
    const changes = [
      { path: 'src/a.ts', kind: 'update', diff: '@@ -1,3 +1,4 @@ ...' },
      { path: 'src/b.ts', kind: 'add', diff: '@@ -0,0 +1,10 @@ ...' },
    ]
    const item = makeFileChange('f1', changes, 'completed')
    const msgs = convertThreadItem(item)
    expect(msgs).toHaveLength(1)
    expect(msgs[0]!.type).toBe('system')
    const sys = msgs[0] as { subtype: string; data: Record<string, unknown> }
    expect(sys.subtype).toBe('file_change')
    const mappedChanges = sys.data.changes as Array<{ path: string; kind: string; diff: string }>
    expect(mappedChanges).toHaveLength(2)
    expect(mappedChanges[0]!.diff).toContain('@@')
    expect(mappedChanges[1]!.diff).toContain('@@')
    expect(sys.data.status).toBe('completed')
  })

  it('preserves unified diff content in fileChange', () => {
    const diff = '@@ -6,5 +6,5 @@\n ## Key Knowledge\n-- old line\n+ new line'
    const changes = [{ path: 'MEMORY.md', kind: 'update', diff }]
    const item = makeFileChange('f2', changes, 'completed')
    const msgs = convertThreadItem(item)
    const data = (msgs[0] as { data: Record<string, unknown> }).data
    const mapped = data.changes as Array<{ diff: string }>
    expect(mapped[0]!.diff).toBe(diff)
  })

  // ── mcpToolCall ────────────────────────────────────────────────

  it('maps mcpToolCall to prefixed tool_use + tool_result', () => {
    const item = makeMcpCall('m1', 'github', 'list_issues', { repo: 'x' }, 'completed')
    const msgs = convertThreadItem(item)
    expect(msgs).toHaveLength(2)
    expect(msgs[0]!.type).toBe('tool_use')
    expect((msgs[0] as { name: string }).name).toBe('mcp__github__list_issues')
    expect(msgs[1]!.type).toBe('tool_result')
  })

  it('maps mcpToolCall error', () => {
    const item = makeMcpCall('m2', 'srv', 'tool', {}, 'failed', null, { message: 'not found' })
    const msgs = convertThreadItem(item)
    expect((msgs[1] as { is_error: boolean }).is_error).toBe(true)
    expect((msgs[1] as { content: string }).content).toBe('not found')
  })

  it('maps mcpToolCall with result content blocks', () => {
    const item = makeMcpCall(
      'm3',
      'srv',
      'tool',
      {},
      'completed',
      { content: [{ type: 'text', text: 'ok' }] },
      null,
    )
    const msgs = convertThreadItem(item)
    expect((msgs[1] as { is_error: boolean }).is_error).toBe(false)
    expect((msgs[1] as { content: string }).content).toBe('ok')
  })

  // ── webSearch ──────────────────────────────────────────────────

  it('maps webSearch to system message', () => {
    const item = makeWebSearch('w1', 'cute cats')
    const msgs = convertThreadItem(item)
    expect(msgs).toHaveLength(1)
    expect(msgs[0]!.type).toBe('system')
    const sys = msgs[0] as { subtype: string; data: Record<string, unknown> }
    expect(sys.subtype).toBe('web_search')
    expect(sys.data.query).toBe('cute cats')
  })

  // ── plan (app-server 新增类型, SDK 无) ─────────────────────────

  it('maps plan to system message', () => {
    const item = makePlan('p1', '1. Research\n2. Implement\n3. Test')
    const msgs = convertThreadItem(item)
    expect(msgs).toHaveLength(1)
    expect(msgs[0]!.type).toBe('system')
    const sys = msgs[0] as { subtype: string; data: Record<string, unknown> }
    expect(sys.subtype).toBe('plan')
    expect(sys.data.text).toBe('1. Research\n2. Implement\n3. Test')
  })

  // ── unknown type ──────────────────────────────────────────────

  it('returns empty array for unknown item types', () => {
    const item = { type: 'contextCompaction', id: 'cc1' } as unknown as AppServerThreadItem
    const msgs = convertThreadItem(item)
    expect(msgs).toEqual([])
  })

  // ── toSDKMessage round-trip ────────────────────────────────────

  it('converts text RuntimeMessage to valid SDKMessage', () => {
    const msgs = convertThreadItem(makeAgentMsg('a1', 'Hello'))
    const sdkMsg = toSDKMessage(msgs[0]!)
    expect(sdkMsg.type).toBe('assistant')
  })

  it('converts thinking RuntimeMessage to valid SDKMessage', () => {
    const msgs = convertThreadItem(makeReasoning('r1', ['thinking...']))
    const sdkMsg = toSDKMessage(msgs[0]!)
    expect(sdkMsg.type).toBe('assistant')
  })

  it('converts system RuntimeMessage to valid SDKMessage', () => {
    const msgs = convertThreadItem(makeFileChange('f1', [], 'completed'))
    const sdkMsg = toSDKMessage(msgs[0]!)
    // file_change → system subtype → toSDKMessage produces 'system' type
    expect(sdkMsg.type).toBe('system')
  })

  it('converts user_text RuntimeMessage to user SDKMessage', () => {
    const msgs = convertThreadItem(makeUserMsg('u1', 'Hello'))
    const sdkMsg = toSDKMessage(msgs[0]!)
    expect(sdkMsg.type).toBe('user')
    // @ts-expect-error message exists on user type SDKMessage
    expect(sdkMsg.message?.role).toBe('user')
  })

  // ── empty input edge cases ─────────────────────────────────────

  it('handles empty userMessage content', () => {
    const item: AppServerThreadItem = {
      type: 'userMessage',
      id: 'u4',
      content: [],
    }
    const msgs = convertThreadItem(item)
    expect(msgs).toHaveLength(1)
    expect(msgs[0]!.type).toBe('user_text')
    expect((msgs[0] as { content: string }).content).toBe('')
  })

  it('handles reasoning with empty content and summary', () => {
    const item = makeReasoning('r3', [], [])
    const msgs = convertThreadItem(item)
    expect(msgs).toHaveLength(1)
    expect(msgs[0]!.type).toBe('thinking')
    expect((msgs[0] as { content: string }).content).toBe('')
  })
})
