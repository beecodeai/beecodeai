import { describe, expect, it } from 'vitest'
import {
  createPullRequestAdapterRegistry,
  type PullRequestCommandResult,
  runPullRequestCommand,
} from '../../src/services/pull-request-adapters.js'

const success: PullRequestCommandResult = {
  succeeded: true,
  exit_code: 0,
  stdout: '',
  stderr: '',
  diagnostic: null,
}

describe('pull request adapter registry', () => {
  it('keeps GitHub view argv and JSON mapping inside the selected adapter', async () => {
    const calls: Array<{ binary: string; args: string[] }> = []
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: () => '/usr/bin/gh',
      command: async (binary, args) => {
        calls.push({ binary, args })
        if (args[1] === 'view') {
          return {
            ...success,
            stdout: JSON.stringify({
              title: 'Adapter view',
              state: 'OPEN',
              author: { login: 'octocat' },
              isDraft: false,
              headRefName: 'feature',
              headRefOid: 'abc123',
              baseRefName: 'main',
              updatedAt: '2026-07-31T00:00:00Z',
              reviewDecision: 'APPROVED',
              mergeable: 'MERGEABLE',
              mergeStateStatus: 'CLEAN',
              statusCheckRollup: [],
            }),
          }
        }
        return { ...success, stdout: JSON.stringify({ behind_by: 2 }) }
      },
    })

    const resolved = registry.resolve('https://github.com/acme/mobile/pull/42')
    await expect(resolved?.adapter.view(resolved.ref)).resolves.toMatchObject({
      title: 'Adapter view',
      state: 'open',
      author: 'octocat',
      mergeable: true,
      merge_state: 'mergeable',
      behind: 2,
    })
    expect(calls[0]).toMatchObject({
      binary: '/usr/bin/gh',
      args: ['pr', 'view', 'https://github.com/acme/mobile/pull/42', '--json', expect.any(String)],
    })
  })

  it('re-resolves the explicit URL and executes the GitHub canonical URL with fixed merge argv', async () => {
    const calls: Array<{ binary: string; args: string[] }> = []
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: (tool) => (tool === 'gh' ? '/usr/bin/gh' : null),
      command: async (binary, args) => {
        calls.push({ binary, args })
        return success
      },
    })

    const resolved = registry.resolve('https://github.com/acme/mobile/pull/42?tab=checks#top')
    expect(resolved?.ref.canonical_url).toBe('https://github.com/acme/mobile/pull/42')

    await expect(resolved?.adapter.merge(resolved.ref)).resolves.toEqual(success)
    expect(calls).toEqual([
      {
        binary: '/usr/bin/gh',
        args: ['pr', 'merge', 'https://github.com/acme/mobile/pull/42', '--merge'],
      },
    ])
  })

  it('uses the GitLab iid, repository path, host environment, and disables auto merge', async () => {
    const calls: Array<{
      binary: string
      args: string[]
      options: { env?: NodeJS.ProcessEnv } | undefined
    }> = []
    const registry = createPullRequestAdapterRegistry({
      resolveBinary: (tool) => (tool === 'glab' ? '/usr/bin/glab' : null),
      command: async (binary, args, options) => {
        calls.push({ binary, args, options })
        return success
      },
    })

    const resolved = registry.resolve(
      'https://gitlab.example.test/group/sub/project/-/merge_requests/17?view=parallel',
    )
    await resolved?.adapter.merge(resolved.ref)

    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      binary: '/usr/bin/glab',
      args: ['mr', 'merge', '17', '--repo', 'group/sub/project', '--yes', '--auto-merge=false'],
      options: {
        env: expect.objectContaining({ GITLAB_HOST: 'gitlab.example.test', NO_COLOR: '1' }),
      },
    })
  })
})

describe('pull request command execution', () => {
  it('executes an absolute binary without a shell and normalizes bounded output', async () => {
    const result = await runPullRequestCommand(process.execPath, [
      '-e',
      "process.stdout.write('\\u001b[31m' + 'x'.repeat(5000) + '\\u001b[0m')",
    ])

    expect(result).toMatchObject({ succeeded: true, exit_code: 0, stderr: '', diagnostic: null })
    expect(result.stdout).not.toContain('\u001b[')
    expect(result.stdout.length).toBeLessThanOrEqual(2000)
  })

  it('returns a readable normalized diagnostic for a non-zero exit', async () => {
    const result = await runPullRequestCommand(process.execPath, [
      '-e',
      "process.stderr.write('\\u001b[31mmerge denied\\u001b[0m'); process.exit(7)",
    ])

    expect(result).toEqual({
      succeeded: false,
      exit_code: 7,
      stdout: '',
      stderr: 'merge denied',
      diagnostic: 'merge denied',
    })
  })

  it('keeps bounded display output while preserving complete JSON for adapter parsing', async () => {
    const largeJson = JSON.stringify({ title: 'x'.repeat(4_000), state: 'OPEN' })
    const result = await runPullRequestCommand(process.execPath, [
      '-e',
      `process.stdout.write(${JSON.stringify(largeJson)})`,
    ])

    expect(result.stdout.length).toBe(2_000)
    expect(result.raw_stdout).toBe(largeJson)
    expect(JSON.parse(result.raw_stdout ?? '')).toMatchObject({ state: 'OPEN' })
  })
})
