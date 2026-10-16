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
  changes: Array<{ path: string; kind: { type: string; move_path: string | null }; diff: string }>,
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

  it('maps fileChange to tool_use + tool_result (aligned with Claude SDK)', () => {
    const changes = [
      { path: 'src/a.ts', kind: { type: 'update', move_path: null }, diff: '@@ -1,3 +1,4 @@ ...' },
      { path: 'src/b.ts', kind: { type: 'add', move_path: null }, diff: '@@ -0,0 +1,10 @@ ...' },
    ]
    const item = makeFileChange('f1', changes, 'completed')
    const msgs = convertThreadItem(item)
    // 2 changes × 2 messages each (tool_use + tool_result) = 4
    expect(msgs).toHaveLength(4)
    expect(msgs[0]!.type).toBe('tool_use')
    expect((msgs[0] as { name: string }).name).toBe('Edit') // update → Edit
    expect(msgs[1]!.type).toBe('tool_result')
    expect(msgs[2]!.type).toBe('tool_use')
    expect((msgs[2] as { name: string }).name).toBe('Write') // add → Write
    expect(msgs[3]!.type).toBe('tool_result')
  })

  it('preserves unified diff as tool_result content', () => {
    const diff = '@@ -6,5 +6,5 @@\n ## Key Knowledge\n-- old line\n+ new line'
    const changes = [{ path: 'MEMORY.md', kind: { type: 'update', move_path: null }, diff }]
    const item = makeFileChange('f2', changes, 'completed')
    const msgs = convertThreadItem(item)
    expect(msgs).toHaveLength(2)
    expect(msgs[0]!.type).toBe('tool_use')
    expect(msgs[1]!.type).toBe('tool_result')
    expect((msgs[1] as { content: string }).content).toBe(diff)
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

  // ── contextCompaction ─────────────────────────────────────────

  it('maps contextCompaction to one context_compaction system message', () => {
    const item = { type: 'contextCompaction', id: 'cc1' } as unknown as AppServerThreadItem
    const msgs = convertThreadItem(item)
    expect(msgs).toEqual([{ type: 'system', subtype: 'context_compaction', data: {} }])
  })

  // ── unknown type ──────────────────────────────────────────────

  it('returns empty array for unknown item types', () => {
    const item = { type: 'enteredReviewMode', id: 'x1' } as unknown as AppServerThreadItem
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

  it('converts fileChange tool_use to assistant SDKMessage', () => {
    const changes = [
      { path: 'f.ts', kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@' },
    ]
    const msgs = convertThreadItem(makeFileChange('f1', changes, 'completed'))
    // fileChange → tool_use + tool_result (aligned with Claude SDK)
    const sdkMsg = toSDKMessage(msgs[0]!)
    expect(sdkMsg.type).toBe('assistant')
  })

  it('converts user_text RuntimeMessage to user SDKMessage', () => {
    const msgs = convertThreadItem(makeUserMsg('u1', 'Hello'))
    const sdkMsg = toSDKMessage(msgs[0]!)
    expect(sdkMsg.type).toBe('user')
    // @ts-expect-error message exists on user type SDKMessage
    expect(sdkMsg.message?.role).toBe('user')
  })

  // ── toSDKMessage error/interrupt coverage (PR #129) ────────────

  it('interrupted → result/success with terminal_reason=aborted_streaming', () => {
    const sdkMsg = toSDKMessage({ type: 'interrupted' })
    expect(sdkMsg.type).toBe('result')
    const r = sdkMsg as {
      subtype: string
      result: string
      is_error: boolean
      terminal_reason?: string
    }
    expect(r.subtype).toBe('success')
    expect(r.result).toBe('Turn interrupted')
    expect(r.is_error).toBe(false)
    expect(r.terminal_reason).toBe('aborted_streaming')
  })

  it('result/error → error_during_execution with errors array', () => {
    const errText = 'HTTP 404: https://api.deepseek.com/v1/responses'
    const sdkMsg = toSDKMessage({ type: 'result', status: 'error', text: errText })
    expect(sdkMsg.type).toBe('result')
    const r = sdkMsg as { subtype: string; is_error: boolean; errors?: string[] }
    expect(r.subtype).toBe('error_during_execution')
    expect(r.is_error).toBe(true)
    expect(r.errors).toEqual([errText])
  })

  it('result/success → success without errors array', () => {
    const sdkMsg = toSDKMessage({ type: 'result', status: 'success', text: 'done' })
    expect(sdkMsg.type).toBe('result')
    const r = sdkMsg as { subtype: string; is_error: boolean; errors?: string[] }
    expect(r.subtype).toBe('success')
    expect(r.is_error).toBe(false)
    expect(r.errors).toBeUndefined()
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

  // ── empty reasoning / agentMessage → skip (regression #183) ───

  it('skips reasoning with empty content and summary', () => {
    const item = makeReasoning('r3', [], [])
    const msgs = convertThreadItem(item)
    expect(msgs).toEqual([])
  })

  it('skips reasoning with whitespace-only content', () => {
    const item = makeReasoning('r4', ['  \n '], [])
    const msgs = convertThreadItem(item)
    expect(msgs).toEqual([])
  })

  it('skips agentMessage with empty text', () => {
    const item = makeAgentMsg('a2', '')
    const msgs = convertThreadItem(item)
    expect(msgs).toEqual([])
  })

  it('skips agentMessage with whitespace-only text', () => {
    const item = makeAgentMsg('a3', '  \n ')
    const msgs = convertThreadItem(item)
    expect(msgs).toEqual([])
  })

  it('keeps non-empty reasoning (content)', () => {
    const item = makeReasoning('r5', ['Let me think...'], [])
    const msgs = convertThreadItem(item)
    expect(msgs).toHaveLength(1)
    expect(msgs[0]!.type).toBe('thinking')
    expect((msgs[0] as { content: string }).content).toBe('Let me think...')
  })

  it('keeps non-empty reasoning (summary fallback)', () => {
    const item = makeReasoning('r6', [], ['Summary text'])
    const msgs = convertThreadItem(item)
    expect(msgs).toHaveLength(1)
    expect(msgs[0]!.type).toBe('thinking')
    expect((msgs[0] as { content: string }).content).toBe('Summary text')
  })

  it('keeps non-empty agentMessage', () => {
    const item = makeAgentMsg('a4', 'I will help')
    const msgs = convertThreadItem(item)
    expect(msgs).toHaveLength(1)
    expect(msgs[0]!.type).toBe('text')
    expect((msgs[0] as { content: string }).content).toBe('I will help')
  })
})
