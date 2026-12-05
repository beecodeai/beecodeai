import { describe, expect, it } from 'vitest'
import { runWithJsonResponse } from './run-cli-test-helpers'

const author = { authorId: 529838, authorType: 'agent', authorTaskId: 1019 }
// 新任务都带时区：当前任务没有时区时取 CLI 本机。
const hostTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone

describe('task CLI placement', () => {
  it('creates a task with repo-id and team-id', async () => {
    const { result, requests } = await runWithJsonResponse(
      [
        'task',
        'create',
        '--team-id',
        '3',
        '--repo-id',
        '7',
        '--title',
        '有库',
        '--source-event',
        '42',
      ],
      { id: 1 },
    )
    expect(result.exitCode).toBe(0)
    const created = requests.find((entry) => entry.request.url.endsWith('/api/task/create'))
    expect(created?.body).toEqual({
      teamId: 3,
      repoId: 7,
      title: '有库',
      sourceEventId: 42,
      timezone: hostTimeZone,
      ...author,
    })
  })

  it('creates a task with only --repo-id (team derived by Server)', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['task', 'create', '--repo-id', '7', '--title', '有库', '--source-event', '42'],
      { id: 1 },
    )
    expect(result.exitCode).toBe(0)
    const created = requests.find((entry) => entry.request.url.endsWith('/api/task/create'))
    expect(created?.body).toEqual({
      repoId: 7,
      title: '有库',
      sourceEventId: 42,
      timezone: hostTimeZone,
      ...author,
    })
  })

  it('creates a replacement with only --replace and a new description', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['task', 'create', '--replace', '12', '--description', '新标准', '--source-event', '42'],
      { id: 1 },
    )
    expect(result.exitCode).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.body).toEqual({
      replaceTaskId: 12,
      description: '新标准',
      sourceEventId: 42,
      ...author,
    })
  })

  it('requires --repo-id before any request', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['task', 'create', '--title', '缺归属', '--source-event', '42'],
      { id: 1 },
    )
    expect(result.exitCode).toBe(1)
    expect(requests).toEqual([])
  })

  it('updates team and repo in one command', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['task', 'update', '--id', '9', '--team-id', '3', '--repo-id', '7'],
      { id: 9 },
    )
    expect(result.exitCode).toBe(0)
    expect(requests[0]?.body).toEqual({
      id: 9,
      teamId: 3,
      repoId: 7,
      ...author,
    })
  })

  it('accepts repo create with empty type', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['repo', 'create', '--team-id', '3', '--name', 'scratch', '--repo-type', 'empty'],
      { id: 9 },
    )
    expect(result.exitCode).toBe(0)
    expect(requests[0]?.body).toMatchObject({ repoType: 'empty', name: 'scratch' })
  })
})
