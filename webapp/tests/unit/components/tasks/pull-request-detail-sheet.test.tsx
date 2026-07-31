import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import {
  buildPullRequestAgentPrompt,
  getPullRequestActions,
  PullRequestDetailSheet,
} from '@/components/tasks/pull-request-detail-sheet'
import type { PullRequestSnapshot } from '@/lib/schemas/pull-request'
import { SdkError } from '@/lib/sdk/errors'

const client = vi.hoisted(() => ({
  current: null as null | {
    pullRequest: { view: ReturnType<typeof vi.fn>; merge: ReturnType<typeof vi.fn> }
  },
}))

vi.mock('@/services/agent-client', () => ({ getClient: () => client.current }))

describe('PullRequestDetailSheet', () => {
  it('identifies the exact clicked pull request in its browser link', () => {
    render(
      <PullRequestDetailSheet
        taskId="repo_1"
        executorAgentId="example"
        onAgentAction={vi.fn()}
        link={{
          href: 'https://github.com/acme/app/pull/42?tab=checks',
          platform: 'github',
          host: 'github.com',
          repository_path: 'acme/app',
          number: 42,
        }}
        open
        onOpenChange={vi.fn()}
      />,
    )

    expect(screen.getByRole('button', { name: /GitHub · acme\/app #42/ })).toBeInTheDocument()
  })

  it.each([
    ['clean mergeable', snapshot(), ['merge']],
    ['behind mergeable', snapshot({ behind: 3 }), ['merge', 'update']],
    [
      'failed CI mergeable',
      snapshot({ checks: [{ name: 'unit', status: 'failed', details_url: null }] }),
      ['merge', 'fix_ci'],
    ],
    ['conflict', snapshot({ mergeable: false, merge_state: 'conflict' }), ['resolve_conflict']],
    ['blocked', snapshot({ mergeable: false, merge_state: 'blocked' }), ['handle']],
    ['unknown', snapshot({ mergeable: null, merge_state: 'unknown' }), ['handle']],
    ['missing behind', snapshot({ behind: null }), ['handle']],
    ['missing merge state', snapshot({ merge_state: null }), ['handle']],
    ['merged', snapshot({ state: 'merged' }), []],
    ['closed', snapshot({ state: 'closed' }), []],
  ])('derives %s actions only from the refreshed snapshot', (_name, current, expected) => {
    expect(getPullRequestActions(current)).toEqual(expected)
  })

  it('builds an actionable executor mention with URL and current behind context', () => {
    expect(
      buildPullRequestAgentPrompt(
        'update',
        {
          href: 'https://github.com/acme/app/pull/42?tab=checks',
          platform: 'github',
          host: 'github.com',
          repository_path: 'acme/app',
          number: 42,
        },
        snapshot({ behind: 3 }),
        'example',
      ),
    ).toContain(
      '[@example](mention://agent/example) 请更新 https://github.com/acme/app/pull/42；当前落后 base 3 commits',
    )
  })

  it('includes failed CI names in the repair prompt', () => {
    expect(
      buildPullRequestAgentPrompt(
        'fix_ci',
        {
          href: 'https://github.com/acme/app/pull/42',
          platform: 'github',
          host: 'github.com',
          repository_path: 'acme/app',
          number: 42,
        },
        snapshot({
          checks: [
            { name: 'unit', status: 'failed', details_url: null },
            { name: 'lint', status: 'cancelled', details_url: null },
          ],
        }),
        'example',
      ),
    ).toContain('失败 CI：unit、lint')
  })

  it('confirms one merge submission, prevents duplicates, and renders the refreshed outcome', async () => {
    const current = snapshot()
    const merge = vi.fn().mockResolvedValue({
      outcome: 'merged',
      cli_succeeded: true,
      snapshot: { ...current, state: 'merged' },
      diagnostic: null,
    })
    client.current = { pullRequest: { view: vi.fn().mockResolvedValue(current), merge } }

    render(
      <PullRequestDetailSheet
        taskId="repo_1"
        executorAgentId="example"
        onAgentAction={vi.fn()}
        link={{
          href: 'https://github.com/acme/app/pull/42',
          platform: 'github',
          host: 'github.com',
          repository_path: 'acme/app',
          number: 42,
        }}
        open
        onOpenChange={vi.fn()}
      />,
    )

    fireEvent.click(await screen.findByRole('button', { name: '合并 PR' }))
    const confirm = screen.getByRole('button', { name: '确认合并' })
    fireEvent.click(confirm)
    fireEvent.click(confirm)

    await waitFor(() => expect(merge).toHaveBeenCalledTimes(1))
    expect(merge).toHaveBeenCalledWith({
      task_id: 'repo_1',
      url: 'https://github.com/acme/app/pull/42',
      author_type: 'human',
    })
    expect(await screen.findByText('平台已确认合并')).toBeInTheDocument()
  })

  it('renders a structured not_merged result and its CLI diagnostic', async () => {
    const current = snapshot()
    client.current = {
      pullRequest: {
        view: vi.fn().mockResolvedValue(current),
        merge: vi.fn().mockResolvedValue({
          outcome: 'not_merged',
          cli_succeeded: false,
          snapshot: current,
          diagnostic: 'branch protection blocked the merge',
        }),
      },
    }
    renderSheet()

    fireEvent.click(await screen.findByRole('button', { name: '合并 PR' }))
    fireEvent.click(screen.getByRole('button', { name: '确认合并' }))

    expect(await screen.findByText('平台未确认合并')).toBeInTheDocument()
    expect(screen.getByText('CLI 执行失败')).toBeInTheDocument()
    expect(screen.getByText('branch protection blocked the merge')).toBeInTheDocument()
  })

  it('shows whether the CLI succeeded when the required post-merge refresh fails', async () => {
    client.current = {
      pullRequest: {
        view: vi.fn().mockResolvedValue(snapshot()),
        merge: vi.fn().mockRejectedValue(
          new SdkError('刷新失败', 500, 'PullRequestAuditFailed', {
            cli_succeeded: true,
            diagnostic: 'platform unavailable',
          }),
        ),
      },
    }
    renderSheet()

    fireEvent.click(await screen.findByRole('button', { name: '合并 PR' }))
    fireEvent.click(screen.getByRole('button', { name: '确认合并' }))

    expect(await screen.findByText(/CLI 已执行成功，但平台状态刷新失败/)).toBeInTheDocument()
    expect(screen.getByText(/platform unavailable/)).toBeInTheDocument()
  })

  it('creates an executor comment from an actionable behind state', async () => {
    const onAgentAction = vi.fn().mockResolvedValue(true)
    client.current = {
      pullRequest: {
        view: vi.fn().mockResolvedValue(snapshot({ behind: 2 })),
        merge: vi.fn(),
      },
    }
    render(
      <PullRequestDetailSheet
        taskId="repo_1"
        executorAgentId="example"
        onAgentAction={onAgentAction}
        link={{
          href: 'https://github.com/acme/app/pull/42?tab=checks',
          platform: 'github',
          host: 'github.com',
          repository_path: 'acme/app',
          number: 42,
        }}
        open
        onOpenChange={vi.fn()}
      />,
    )

    fireEvent.click(await screen.findByRole('button', { name: '让 Agent 更新 PR' }))
    await waitFor(() => expect(onAgentAction).toHaveBeenCalledTimes(1))
    expect(onAgentAction.mock.calls[0][0]).toContain('mention://agent/example')
    expect(onAgentAction.mock.calls[0][0]).toContain('当前落后 base 2 commits')
  })

  it('does not guess an Agent when the task has no executor', async () => {
    client.current = {
      pullRequest: {
        view: vi.fn().mockResolvedValue(snapshot({ mergeable: false, merge_state: 'conflict' })),
        merge: vi.fn(),
      },
    }
    render(
      <PullRequestDetailSheet
        taskId="repo_1"
        executorAgentId={null}
        onAgentAction={vi.fn()}
        link={{
          href: 'https://github.com/acme/app/pull/42',
          platform: 'github',
          host: 'github.com',
          repository_path: 'acme/app',
          number: 42,
        }}
        open
        onOpenChange={vi.fn()}
      />,
    )

    expect(await screen.findByRole('button', { name: '让 Agent 解决冲突' })).toBeDisabled()
    expect(screen.getByText(/任务未指定执行者/)).toBeInTheDocument()
  })
})

function renderSheet() {
  return render(
    <PullRequestDetailSheet
      taskId="repo_1"
      executorAgentId="example"
      onAgentAction={vi.fn()}
      link={{
        href: 'https://github.com/acme/app/pull/42',
        platform: 'github',
        host: 'github.com',
        repository_path: 'acme/app',
        number: 42,
      }}
      open
      onOpenChange={vi.fn()}
    />,
  )
}

function snapshot(overrides: Partial<PullRequestSnapshot> = {}): PullRequestSnapshot {
  return {
    title: 'PR',
    state: 'open',
    author: 'code1',
    is_draft: false,
    head: { label: 'feature', sha: 'abc' },
    base: { label: 'main' },
    updated_at: 1,
    checks: [],
    review_decision: 'approved',
    mergeable: true,
    merge_state: 'mergeable',
    behind: 0,
    ...overrides,
  }
}
