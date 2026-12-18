import { describe, expect, it } from 'vitest'
import {
  isOpenCodeV2ContentFilterError,
  isOpenCodeV2ContentFilterFinish,
  openCodeV2ErrorText,
  openCodeV2ToolContentText,
  readOpenCodeV2SessionId,
} from '../../../src/runtime/shared/opencode-v2-converter'
import { readOpenCodeV2Usage } from '../../../src/runtime/shared/opencode-v2-usage'

describe('opencode v2 converter', () => {
  it('读取 sessionID，非 session 事件返回 undefined', () => {
    expect(
      readOpenCodeV2SessionId({
        type: 'session.text.delta',
        data: { sessionID: 'ses-1' },
      } as never),
    ).toBe('ses-1')
    expect(readOpenCodeV2SessionId({ type: 'server.connected', data: {} } as never)).toBeUndefined()
  })

  it('工具 content 转文本，文件条目带标签', () => {
    expect(
      openCodeV2ToolContentText([
        { type: 'text', text: 'first' },
        { type: 'file', uri: 'file:///tmp/a.png', name: 'a.png', mime: 'image/png' },
        { type: 'text', text: 'second' },
      ]),
    ).toBe('first\n[file a.png image/png]\nsecond')
  })

  it('结构化错误与内容审查识别', () => {
    expect(openCodeV2ErrorText({ message: 'boom' })).toBe('boom')
    expect(openCodeV2ErrorText({ type: 'provider.transport' })).toBe('provider.transport')
    expect(openCodeV2ErrorText(undefined)).toBeUndefined()
    expect(openCodeV2ErrorText({})).toBeUndefined()
    expect(openCodeV2ErrorText({ message: '   ', type: '' })).toBeUndefined()
    expect(isOpenCodeV2ContentFilterError({ type: 'provider.content-filter' })).toBe(true)
    expect(isOpenCodeV2ContentFilterError({ type: 'provider.transport' })).toBe(false)
    expect(isOpenCodeV2ContentFilterFinish('content-filter')).toBe(true)
  })
})

describe('opencode v2 usage', () => {
  it('total = input + output + reasoning + cache.read + cache.write', () => {
    expect(
      readOpenCodeV2Usage(
        { input: 10, output: 5, reasoning: 3, cache: { read: 7, write: 2 } },
        { providerID: 'p', id: 'm' },
      ),
    ).toEqual({ providerID: 'p', modelID: 'm', totalTokens: 27 })
  })

  it('缺字段/非法值返回 null', () => {
    expect(readOpenCodeV2Usage({ input: 1 }, { providerID: 'p', id: 'm' })).toBeNull()
    expect(readOpenCodeV2Usage({ input: 1, output: -2 }, { providerID: 'p', id: 'm' })).toBeNull()
    expect(readOpenCodeV2Usage({ input: 1, output: 2 }, undefined)).toBeNull()
  })
})
