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

  it('explains an unavailable Gitee login while keeping the platform link accessible', async () => {
    client.current = {
      pullRequest: {
        view: vi.fn().mockRejectedValue(
          new SdkError('读取平台状态失败', 500, 'PullRequestViewFailed', {
            platform: 'gitee',
            reason: 'unauthenticated',
            diagnostic: 'token expired',
          }),
        ),
        merge: vi.fn(),
      },
    }
    renderSheet({
      href: 'https://gitee.com/acme/app/pulls/42',
      platform: 'gitee',
      host: 'gitee.com',
      repository_path: 'acme/app',
      number: 42,
    })

    expect(await screen.findByText('Gitee 尚未登录')).toBeInTheDocument()
    expect(screen.getByText(/请在 daemon 所在设备完成 Gitee MCP 登录/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Gitee · acme\/app #42/ })).toBeInTheDocument()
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
    ['missing behind', snapshot({ behind: null }), ['merge']],
    ['missing merge state', snapshot({ merge_state: null }), ['handle']],
    ['unknown state', snapshot({ state: null }), ['handle']],
    ['draft', snapshot({ is_draft: true }), ['handle']],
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

  it('submits one merge directly, prevents duplicates, and renders the returned outcome', async () => {
    const current = snapshot()
    const merge = vi.fn().mockResolvedValue({
      outcome: 'merged',
      cli_succeeded: true,
      cli_failure_reason: null,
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

    const mergeButton = await screen.findByRole('button', { name: '合并 PR' })
    fireEvent.click(mergeButton)
    fireEvent.click(mergeButton)

    await waitFor(() => expect(merge).toHaveBeenCalledTimes(1))
    expect(merge).toHaveBeenCalledWith({
      task_id: 'repo_1',
      url: 'https://github.com/acme/app/pull/42',
      author_type: 'human',
    })
    expect(await screen.findByText('平台已确认合并')).toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: '确认合并 PR/MR' })).not.toBeInTheDocument()
  })

  it('renders a structured not_merged result and its CLI diagnostic', async () => {
    const current = snapshot()
    client.current = {
      pullRequest: {
        view: vi.fn().mockResolvedValue(current),
        merge: vi.fn().mockResolvedValue({
          outcome: 'not_merged',
          cli_succeeded: false,
          cli_failure_reason: 'rejected',
          snapshot: current,
          diagnostic: 'branch protection blocked the merge',
        }),
      },
    }
    renderSheet()

    fireEvent.click(await screen.findByRole('button', { name: '合并 PR' }))

    expect(await screen.findByText('平台未确认合并')).toBeInTheDocument()
    expect(screen.getByText('CLI 执行失败')).toBeInTheDocument()
    expect(screen.getByText('平台拒绝了本次合并')).toBeInTheDocument()
    fireEvent.click(screen.getByText('查看技术诊断'))
    expect(screen.getByText('branch protection blocked the merge')).toBeInTheDocument()
  })

  it('shows whether the CLI succeeded when the required post-merge refresh fails', async () => {
    client.current = {
      pullRequest: {
        view: vi.fn().mockResolvedValue(snapshot()),
        merge: vi.fn().mockRejectedValue(
          new SdkError('刷新失败', 500, 'PullRequestMergeFailed', {
            phase: 'post_view',
            cli_succeeded: true,
            cli_failure_reason: null,
            diagnostic: 'platform unavailable',
          }),
        ),
      },
    }
    renderSheet()

    fireEvent.click(await screen.findByRole('button', { name: '合并 PR' }))

    expect(await screen.findByText(/CLI 已执行成功，但平台状态刷新失败/)).toBeInTheDocument()
    expect(screen.getByText(/platform unavailable/)).toBeInTheDocument()
  })

  it('keeps terminal details compact even when stale decision fields conflict', async () => {
    client.current = {
      pullRequest: {
        view: vi.fn().mockResolvedValue(
          snapshot({
            state: 'merged',
            mergeable: null,
            merge_state: 'unknown',
            behind: 9,
            checks: [{ name: 'build', status: 'failed', details_url: null }],
          }),
        ),
        merge: vi.fn(),
      },
    }
    renderSheet()

    expect(await screen.findByText('已合并')).toBeInTheDocument()
    expect(screen.queryByText('合并状态未知')).not.toBeInTheDocument()
    expect(screen.queryByText(/落后 base/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '合并 PR' })).not.toBeInTheDocument()
    expect(screen.queryByText('build')).not.toBeInTheDocument()
  })

  it('refreshes manually, prevents duplicate refreshes, and keeps a stale snapshot on failure', async () => {
    let rejectRefresh: ((reason: Error) => void) | undefined
    const view = vi
      .fn()
      .mockResolvedValueOnce(snapshot({ title: 'Readable snapshot' }))
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectRefresh = reject
          }),
      )
    client.current = { pullRequest: { view, merge: vi.fn() } }
    renderSheet()

    expect(await screen.findByText('Readable snapshot')).toBeInTheDocument()
    const refresh = screen.getByRole('button', { name: '刷新平台状态' })
    fireEvent.click(refresh)
    fireEvent.click(refresh)
    expect(view).toHaveBeenCalledTimes(2)
    expect(screen.getByText('Readable snapshot')).toBeInTheDocument()

    rejectRefresh?.(new Error('network unavailable'))
    expect(await screen.findByText('刷新失败，当前显示的是上次结果')).toBeInTheDocument()
    expect(screen.getByText(/network unavailable/)).toBeInTheDocument()
    expect(screen.getByText('Readable snapshot')).toBeInTheDocument()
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

function renderSheet(
  link = {
    href: 'https://github.com/acme/app/pull/42',
    platform: 'github',
    host: 'github.com',
    repository_path: 'acme/app',
    number: 42,
  },
) {
  return render(
    <PullRequestDetailSheet
      taskId="repo_1"
      executorAgentId="example"
      onAgentAction={vi.fn()}
      link={link}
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
