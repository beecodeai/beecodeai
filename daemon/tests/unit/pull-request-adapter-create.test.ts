import { describe, expect, it } from 'vitest'
import type { PullRequestCreateInput } from '../../src/services/pull-request-adapter-types'
import {
  createPullRequestAdapterRegistry,
  type PullRequestCommand,
  type PullRequestCommandResult,
} from '../../src/services/pull-request-adapters'

function ok(stdout: string, stderr = ''): PullRequestCommandResult {
  return { succeeded: true, exit_code: 0, raw_stdout: stdout, stdout, stderr, diagnostic: null }
}

const input: PullRequestCreateInput = {
  host: 'github.com',
  repositoryPath: 'acme/repo',
  title: 'Add feature',
  body: 'body',
  base: 'main',
  head: 'feature',
  draft: true,
}

function gitHubArgs() {
  return [
    'pr',
    'create',
    '--repo',
    'github.com/acme/repo',
    '--title',
    'Add feature',
    '--body',
    'body',
    '--base',
    'main',
    '--head',
    'feature',
    '--draft',
  ]
}

describe('pull request adapter create', () => {
  it('creates via gh pr create and parses the printed URL', async () => {
    const calls: Array<{ tool: string; args: string[] }> = []
    const command: PullRequestCommand = async (tool, args) => {
      calls.push({ tool, args })
      return ok('https://github.com/acme/repo/pull/42\n')
    }
    const adapter = createPullRequestAdapterRegistry({ command }).resolvePlatform('github')
    await expect(adapter?.create(input)).resolves.toEqual({
      canonicalUrl: 'https://github.com/acme/repo/pull/42',
    })
    expect(calls).toEqual([{ tool: 'gh', args: gitHubArgs() }])
  })

  it('passes an empty --body flag for GitHub when no body is given', async () => {
    const calls: string[][] = []
    const command: PullRequestCommand = async (tool, args) => {
      calls.push([tool, ...args])
      return ok('https://github.com/acme/repo/pull/43')
    }
    const adapter = createPullRequestAdapterRegistry({ command }).resolvePlatform('github')
    await adapter?.create({ ...input, body: undefined })
    const args = calls[0]?.slice(1) ?? []
    expect(args[args.indexOf('--body') + 1]).toBe('')
    expect(args).not.toContain('undefined')
  })

  it('creates via glab mr create with the GitLab host env', async () => {
    const calls: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = []
    const command: PullRequestCommand = async (_tool, args, options) => {
      calls.push({ args, env: options?.env })
      return ok('Created https://gitlab.example.com/acme/repo/-/merge_requests/7')
    }
    const adapter = createPullRequestAdapterRegistry({ command }).resolvePlatform('gitlab')
    const result = await adapter?.create({ ...input, host: 'gitlab.example.com' })
    expect(result?.canonicalUrl).toBe('https://gitlab.example.com/acme/repo/-/merge_requests/7')
    expect(calls[0]?.args).toEqual([
      'mr',
      'create',
      '--repo',
      'acme/repo',
      '--title',
      'Add feature',
      '--description',
      'body',
      '--target-branch',
      'main',
      '--source-branch',
      'feature',
      '--yes',
      '--draft',
    ])
    expect(calls[0]?.env?.GITLAB_HOST).toBe('gitlab.example.com')
  })

  it('creates via gitee.create_pull and reads html_url', async () => {
    const calls: string[][] = []
    const command: PullRequestCommand = async (tool, args) => {
      calls.push([tool, ...args])
      return ok(JSON.stringify({ html_url: 'https://gitee.com/acme/repo/pulls/9' }))
    }
    const adapter = createPullRequestAdapterRegistry({ command }).resolvePlatform('gitee')
    const result = await adapter?.create({ ...input, host: 'gitee.com' })
    expect(result?.canonicalUrl).toBe('https://gitee.com/acme/repo/pulls/9')
    const args = calls[0]?.slice(1) ?? []
    expect(args.slice(0, 2)).toEqual(['call', 'gitee.create_pull'])
    expect(JSON.parse(args[args.indexOf('--args') + 1] ?? '{}')).toMatchObject({
      owner: 'acme',
      repo: 'repo',
      title: 'Add feature',
      head: 'feature',
      base: 'main',
      body: 'body',
      draft: true,
    })
  })

  it('creates via tea api and applies the WIP draft prefix idempotently', async () => {
    const calls: Array<{ args: string[]; cwd?: string }> = []
    const command: PullRequestCommand = async (_tool, args, options) => {
      calls.push({ args, cwd: options?.cwd })
      return ok(
        JSON.stringify({ html_url: 'https://gitea.example.com/acme/repo/pulls/3' }),
        'HTTP/1.1 201 Created',
      )
    }
    const adapter = createPullRequestAdapterRegistry({
      command,
      teaLogin: async () => 'example',
      teaCwd: async () => '/scratch',
    }).resolvePlatform('gitea')
    const result = await adapter?.create({ ...input, host: 'gitea.example.com' })
    expect(result?.canonicalUrl).toBe('https://gitea.example.com/acme/repo/pulls/3')
    const args = calls[0]?.args ?? []
    expect(args.slice(0, 7)).toEqual(['api', '--include', '--login', 'example', '-X', 'POST', '-d'])
    expect(args.at(-1)).toBe('/repos/acme/repo/pulls')
    expect(JSON.parse(args[args.indexOf('-d') + 1] ?? '{}')).toEqual({
      title: 'WIP: Add feature',
      head: 'feature',
      base: 'main',
      body: 'body',
    })
    expect(calls[0]?.cwd).toBe('/scratch')

    await adapter?.create({ ...input, host: 'gitea.example.com', title: 'WIP: Add feature' })
    const second = calls[1]?.args ?? []
    expect(JSON.parse(second[second.indexOf('-d') + 1] ?? '{}').title).toBe('WIP: Add feature')
  })

  it('classifies a failed create command and missing URL output', async () => {
    const failed: PullRequestCommand = async () => ({
      succeeded: false,
      exit_code: 1,
      stdout: '',
      stderr: 'auth failed',
      diagnostic: 'auth failed',
      failure_reason: 'unauthenticated',
    })
    const failedAdapter = createPullRequestAdapterRegistry({ command: failed }).resolvePlatform(
      'github',
    )
    await expect(failedAdapter?.create(input)).rejects.toMatchObject({ reason: 'unauthenticated' })

    const noUrl: PullRequestCommand = async () => ok('created without a link\n')
    const noUrlAdapter = createPullRequestAdapterRegistry({ command: noUrl }).resolvePlatform(
      'github',
    )
    await expect(noUrlAdapter?.create(input)).rejects.toMatchObject({ reason: 'invalid_output' })
  })
})
