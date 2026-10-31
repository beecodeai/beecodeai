import { decode } from '@toon-format/toon'
import { describe, expect, it } from 'vitest'
import { runWithJsonResponse } from './run-cli-test-helpers'

const preference = {
  id: 9,
  title: '任务',
  repoId: 2,
  repoName: 'repo',
  ownerUserId: 1,
  pinnedAt: 123,
  watching: false,
}

describe('task preference CLI', () => {
  it('maps set-pinned true/false to task/setPinned and prints the API snapshot', async () => {
    for (const [value, expected] of [
      ['true', true],
      ['false', false],
    ] as const) {
      const { result, requests } = await runWithJsonResponse(
        ['task', 'set-pinned', '--id', '9', '--pinned', value],
        preference,
      )
      expect(result.exitCode).toBe(0)
      expect(requests).toHaveLength(1)
      expect(requests[0]?.request.url).toBe(
        'https://server.example.test/control/api/task/setPinned',
      )
      expect(requests[0]?.body).toEqual({ id: 9, pinned: expected })
      const decoded = decode(result.stdout.trim()) as Record<string, unknown>
      expect(decoded).toMatchObject(preference)
    }
  })

  it('maps set-watching true/false to task/setWatching and prints the API snapshot', async () => {
    for (const [value, expected] of [
      ['true', true],
      ['false', false],
    ] as const) {
      const { result, requests } = await runWithJsonResponse(
        ['task', 'set-watching', '--id', '9', '--watching', value],
        { ...preference, watching: expected },
      )
      expect(result.exitCode).toBe(0)
      expect(requests).toHaveLength(1)
      expect(requests[0]?.request.url).toBe(
        'https://server.example.test/control/api/task/setWatching',
      )
      expect(requests[0]?.body).toEqual({ id: 9, watching: expected })
      const decoded = decode(result.stdout.trim()) as Record<string, unknown>
      expect(decoded).toMatchObject({ ...preference, watching: expected })
    }
  })

  it('rejects non-boolean values locally without sending a request', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['task', 'set-pinned', '--id', '9', '--pinned', 'yes'],
      preference,
    )
    expect(result.exitCode).toBe(1)
    expect(requests).toHaveLength(0)
    expect(result.stderr).toContain('--pinned 只能是 true 或 false')
  })

  it('requires the explicit boolean option', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['task', 'set-watching', '--id', '9'],
      preference,
    )
    expect(result.exitCode).toBe(1)
    expect(requests).toHaveLength(0)
    expect(result.stderr).toContain('--watching')
  })

  it('exposes both commands and their help rule', async () => {
    const top = await runWithJsonResponse(['task', '--help'], {})
    expect(top.result.exitCode).toBe(0)
    expect(top.result.stdout).toContain('set-pinned')
    expect(top.result.stdout).toContain('set-watching')

    const command = await runWithJsonResponse(['task', 'set-pinned', '--help'], {})
    expect(command.result.exitCode).toBe(0)
    expect(command.result.stdout).toContain('--pinned')
    expect(command.result.stdout).toContain('true')
    expect(command.result.stdout).toContain('执行者')
  })

  it('task get projects pinnedAt/watching when present', async () => {
    const { result } = await runWithJsonResponse(['task', 'get', '--id', '9'], {
      id: 9,
      title: '任务',
      ownerUserId: 1,
      pinnedAt: 123,
      watching: true,
    })
    expect(result.exitCode).toBe(0)
    const decoded = decode(result.stdout.trim()) as Record<string, unknown>
    expect(decoded).toMatchObject({ id: 9, pinnedAt: 123, watching: true })
  })

  it('task get omits absent personal-state keys', async () => {
    const { result } = await runWithJsonResponse(['task', 'get', '--id', '9'], {
      id: 9,
      title: '任务',
      ownerUserId: 1,
    })
    expect(result.exitCode).toBe(0)
    const decoded = decode(result.stdout.trim()) as Record<string, unknown>
    expect(decoded).not.toHaveProperty('pinnedAt')
    expect(decoded).not.toHaveProperty('watching')
  })
})
