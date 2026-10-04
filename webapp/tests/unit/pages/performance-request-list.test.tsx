import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import type { PerformanceRecord } from '@/lib/sdk/modules/model-performance'
import { RequestList } from '@/pages/performance/request-list'
import { useModelPerformanceStore } from '@/services/model-performance-store'

function record(id: number, overrides: Partial<PerformanceRecord> = {}): PerformanceRecord {
  return {
    id,
    startedAt: 1000 + id,
    sessionId: 1,
    taskId: null,
    agentId: null,
    runtimeType: 'deepseekharness',
    providerId: 9,
    modelApi: 'openai.chat',
    requestedModel: `model-${id}`,
    responseModel: null,
    endpointClass: 'openai.chat',
    isStream: true,
    upstreamHeadersMs: null,
    firstBodyByteMs: null,
    firstModelEventMs: null,
    generationMs: null,
    totalMs: 100,
    streamGapMaxMs: null,
    outcome: 'completed',
    httpStatus: 200,
    errorClass: null,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
    requestBytes: 1,
    responseBytes: 1,
    requestHeaderBytes: 1,
    responseHeaderBytes: 1,
    responseCompression: 'none',
    proxyMode: 'direct',
    proxySource: null,
    requestPath: null,
    upstreamRequestId: null,
    timezone: 'UTC',
    ...overrides,
  }
}

beforeEach(() => {
  useModelPerformanceStore.getState().reset()
})

describe('RequestList', () => {
  it('副标题默认显示「最近」并给出已加载/总条数', () => {
    useModelPerformanceStore.setState({
      records: [record(1), record(2)],
      recordsTotal: 100,
      problemOnly: false,
      modelOnly: true,
    })
    render(<RequestList />)
    expect(screen.getByText('最近 · 2 条 · 共 100 条')).toBeInTheDocument()
  })

  it('只看问题时副标题显示「按影响」，不写死最近', () => {
    useModelPerformanceStore.setState({
      records: [record(1)],
      recordsTotal: 3,
      problemOnly: true,
      modelOnly: true,
    })
    render(<RequestList />)
    expect(screen.getByText('按影响 · 1 条 · 共 3 条')).toBeInTheDocument()
  })

  it('提供两个独立开关且不提供「加载更多」', () => {
    useModelPerformanceStore.setState({ records: [record(1)], recordsTotal: 100 })
    render(<RequestList />)
    expect(screen.getByRole('button', { name: '只看问题' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '含非模型' })).toBeInTheDocument()
    expect(screen.queryByText('加载更多')).not.toBeInTheDocument()
    expect(screen.queryByText('显示更多')).not.toBeInTheDocument()
  })

  it('含非模型开启时展示非模型请求', () => {
    useModelPerformanceStore.setState({
      records: [
        record(1, { endpointClass: 'other', requestedModel: null, requestPath: '/v1/files' }),
      ],
      recordsTotal: 1,
      modelOnly: false,
    })
    render(<RequestList />)
    expect(screen.getByText('/v1/files')).toBeInTheDocument()
    expect(screen.getByText(/^非模型 ·/)).toBeInTheDocument()
  })
})
