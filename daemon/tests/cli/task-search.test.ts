import { decode } from '@toon-format/toon'
import { describe, expect, it } from 'vitest'
import { runWithJsonResponse } from './run-cli-test-helpers'

const searchResponse = {
  items: [
    {
      task: {
        id: 42,
        title: '修复中文搜索',
        repoId: 7,
        repoName: 'beecodeai',
        status: 'open',
        updatedAt: 1_776_000_000_000,
      },
      match: {
        parts: [
          { text: '错误：', highlighted: false },
          { text: '中文分词', highlighted: true },
          { text: '未命中', highlighted: false },
        ],
      },
    },
  ],
  nextOffset: 10,
}

describe('task search', () => {
  it('normalizes repeated and comma-separated repo IDs and renders human output', async () => {
    const { result, requests } = await runWithJsonResponse(
      [
        'task',
        'search',
        '中文 分词',
        '--repo-id',
        '1,2',
        '--repo-id',
        '2',
        '--repo-id',
        '3',
        '--offset',
        '10',
      ],
      searchResponse,
    )

    expect(result.exitCode).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0].request.url).toBe('https://server.example.test/control/api/task/search')
    expect(requests[0].body).toEqual({
      query: '中文 分词',
      repoIds: [1, 2, 3],
      offset: 10,
    })
    const decoded = decode(result.stdout.trim()) as {
      items: Array<{
        task: { id: number; updatedAt: string }
        match: { parts: Array<{ text: string }> }
      }>
    }
    expect(decoded.items[0]?.task.id).toBe(42)
    // 原始输出命令也走共享时间戳归一：task.updatedAt 变 ISO
    expect(decoded.items[0]?.task.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(decoded.items[0]?.match.parts.map((part) => part.text).join('')).toBe(
      '错误：中文分词未命中',
    )
  })

  it('prints the API response unchanged in JSON mode', async () => {
    const { result } = await runWithJsonResponse(
      ['--json', 'task', 'search', '中文'],
      searchResponse,
    )

    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual(searchResponse)
  })

  it('renders an explicit empty result', async () => {
    const { result } = await runWithJsonResponse(['task', 'search', '不存在'], {
      items: [],
      nextOffset: null,
    })

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('items: []')
  })

  it('requires a query before HTTP', async () => {
    const { result, requests } = await runWithJsonResponse(['task', 'search'], searchResponse)

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain("missing required argument 'query'")
    expect(requests).toEqual([])
  })

  it.each([
    [['task', 'search', '中文', '--repo-id', '1,x'], 'Repo ID 必须是正整数'],
    [['task', 'search', '中文', '--offset', '-1'], 'offset 必须是非负整数'],
  ] as const)('rejects invalid search options before HTTP', async (argv, message) => {
    const { result, requests } = await runWithJsonResponse([...argv], searchResponse)

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain(message)
    expect(requests).toEqual([])
  })
})
