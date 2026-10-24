import { describe, expect, it } from 'vitest'
import { runWithJsonResponse } from './run-cli-test-helpers'

const author = { authorId: 529838, authorType: 'agent', authorTaskId: 1019 }

describe('task CLI placement', () => {
  it('creates a repo-less task with only --team-id', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['task', 'create', '--team-id', '3', '--title', '无库', '--source-event', '42'],
      { id: 1 },
    )
    expect(result.exitCode).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.body).toEqual({
      teamId: 3,
      title: '无库',
      sourceEventId: 42,
      ...author,
    })
  })

  it('creates a task with only --repo-id (team derived by Server)', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['task', 'create', '--repo-id', '7', '--title', '有库', '--source-event', '42'],
      { id: 1 },
    )
    expect(result.exitCode).toBe(0)
    expect(requests[0]?.body).toEqual({
      repoId: 7,
      title: '有库',
      sourceEventId: 42,
      ...author,
    })
  })

  it('rejects create with neither --team-id nor --repo-id before any request', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['task', 'create', '--title', '缺归属', '--source-event', '42'],
      { id: 1 },
    )
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('必须指定 --team-id 或 --repo-id')
    expect(requests).toEqual([])
  })

  it('updates team and clears repo in one command', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['task', 'update', '--id', '9', '--team-id', '3', '--clear-repo'],
      { id: 9 },
    )
    expect(result.exitCode).toBe(0)
    expect(requests[0]?.body).toEqual({
      id: 9,
      teamId: 3,
      repoId: null,
      ...author,
    })
  })

  it('rejects --clear-repo together with --repo-id', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['task', 'update', '--id', '9', '--clear-repo', '--repo-id', '7'],
      { id: 9 },
    )
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('不能同时指定 --clear-repo 和 --repo-id')
    expect(requests).toEqual([])
  })

  it('rejects repo create with the removed empty type', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['repo', 'create', '--team-id', '3', '--name', 'scratch', '--repo-type', 'empty'],
      { id: 9 },
    )
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('--repo-type 只支持 git 或 local_path')
    expect(requests).toEqual([])
  })
})
