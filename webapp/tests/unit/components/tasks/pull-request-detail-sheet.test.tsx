import { setTimeout as sleep } from 'node:timers/promises'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildPullRequestAgentPrompt,
  getPullRequestAction,
} from '@/components/tasks/pull-request-detail-actions'
import { PullRequestDetailSheet } from '@/components/tasks/pull-request-detail-sheet'
import type { PullRequestSnapshot } from '@/lib/schemas/pull-request'
import { SdkError } from '@/lib/sdk/errors'
import { useTaskStore } from '@/services/task-store'

const client = vi.hoisted(() => ({
  current: null as null | {
    pullRequest: {
      view: ReturnType<typeof vi.fn>
      merge: ReturnType<typeof vi.fn>
      listComputers?: ReturnType<typeof vi.fn>
    }
  },
}))

vi.mock('@/services/agent-client', () => ({ getClient: () => client.current }))

// 组件内的 openComputers 用 router navigate；本单测不渲染 Router，直接 mock 掉。
vi.mock('react-router', async () => {
  const actual = await vi.importActual<typeof import('react-router')>('react-router')
  return { ...actual, useNavigate: () => vi.fn() }
})

afterEach(async () => {
  cleanup()
  useTaskStore.setState({ pullRequestStates: {} })
  await sleep(0)
})

describe('PullRequestDetailSheet', () => {
  it('keeps the number visible while truncating a long repository in the compact Sheet header', () => {
    render(
      <PullRequestDetailSheet
        taskId="repo_1"
        executorAgentId="example"
        onAgentAction={vi.fn()}
        link={{
          href: 'https://github.com/acme/a-very-long-repository-name/pull/42?tab=checks',
          canonicalUrl: 'https://github.com/acme/a-very-long-repository-name/pull/42',
          platform: 'github',
          host: 'github.com',
          repositoryPath: 'acme/a-very-long-repository-name',
          number: 42,
        }}
        open
        onOpenChange={vi.fn()}
      />,
    )

    const link = screen.getByRole('button', {
      name: /GitHub · acme\/a-very-long-repository-name · 变更 #42/,
    })
    expect(link).toBeInTheDocument()
    expect(link).toHaveTextContent('变更 #42')
    expect(link).not.toHaveTextContent('GitHub')
    const number = within(link).getByText('变更 #42')
    const repository = within(link).getByText('acme/a-very-long-repository-name')
    expect(number).toHaveClass('shrink-0', 'font-semibold')
    // 链接行顺序：PR 图标 → 变更号 → · → 仓库 → 外链图标
    expect(number.parentElement).toBe(link)
    expect(number.previousElementSibling?.tagName.toLowerCase()).toBe('svg')
    expect(link).toHaveClass('items-center')
    expect(repository).toHaveClass('min-w-0', 'text-scroll')
    expect(repository).not.toHaveClass('break-all')
    // 链接行是头部第一行（headerTop），不在 h2 里；外链图标紧跟仓库文字。
    expect(link.closest('h2')).toBeNull()
    expect(link).toHaveClass('md:min-h-10')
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
      canonicalUrl: 'https://gitee.com/acme/app/pulls/42',
      platform: 'gitee',
      host: 'gitee.com',
      repositoryPath: 'acme/app',
      number: 42,
    })

    expect(await screen.findByText('Gitee 尚未登录')).toBeInTheDocument()
    expect(screen.getByText(/请在目标电脑完成 Gitee MCP 登录/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Gitee · acme\/app · 变更 #42/ })).toBeInTheDocument()
  })

  it('guides a Gitea login through tea and never shows other CLI names', async () => {
    client.current = {
      pullRequest: {
        view: vi.fn().mockRejectedValue(
          new SdkError('读取平台状态失败', 500, 'PullRequestViewFailed', {
            platform: 'gitea',
            reason: 'unauthenticated',
            diagnostic: 'HTTP/1.1 401 Unauthorized',
          }),
        ),
        merge: vi.fn(),
      },
    }
    renderSheet({
      href: 'https://gitea.example.com/acme/app/pulls/42',
      canonicalUrl: 'https://gitea.example.com/acme/app/pulls/42',
      platform: 'gitea',
      host: 'gitea.example.com',
      repositoryPath: 'acme/app',
      number: 42,
    })

    expect(await screen.findByText('Gitea 尚未登录')).toBeInTheDocument()
    expect(screen.getByText(/请在目标电脑完成 Gitea CLI（tea）登录/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Gitea · acme\/app · 变更 #42/ })).toBeInTheDocument()
    expect(screen.queryByText(/glab/)).not.toBeInTheDocument()
    expect(screen.queryByText(/mcporter/)).not.toBeInTheDocument()
  })

  it('shows a missing change instead of a server error when the platform answers 404', async () => {
    client.current = {
      pullRequest: {
        view: vi
          .fn()
          .mockRejectedValue(
            new SdkError(
              '变更不存在，可能还没有创建，或执行电脑上的平台账号没有访问权限',
              404,
              'PullRequestNotFound',
              { platform: 'gitea', reason: 'not_found', diagnostic: 'not found' },
            ),
          ),
        merge: vi.fn(),
      },
    }
    renderSheet({
      href: 'https://gitea.example.com/acme/app/pulls/42',
      canonicalUrl: 'https://gitea.example.com/acme/app/pulls/42',
      platform: 'gitea',
      host: 'gitea.example.com',
      repositoryPath: 'acme/app',
      number: 42,
    })

    expect(await screen.findByText('Gitea 变更不存在')).toBeInTheDocument()
    expect(screen.getByText(/请检查执行电脑上的平台账号是否有访问权限/)).toBeInTheDocument()
    expect(screen.queryByText(/暂时无法访问/)).not.toBeInTheDocument()
    expect(screen.queryByText(/服务器/)).not.toBeInTheDocument()
  })

  it.each([
    ['clean mergeable', snapshot(), { merge: true, agent: null }],
    [
      'warning mergeable',
      snapshot({
        mergeConditions: [{ level: 'warning', text: '源分支落后 main 3 个提交', action: 'update' }],
      }),
      { merge: true, agent: 'update' },
    ],
    [
      'failed CI mergeable',
      snapshot({
        mergeConditions: [{ level: 'warning', text: 'CI 有 1 项失败：unit', action: 'fix_ci' }],
      }),
      { merge: true, agent: 'fix_ci' },
    ],
    [
      'conflict',
      snapshot({
        mergeable: false,
        mergeState: 'conflict',
        mergeConditions: [{ level: 'blocking', text: '存在冲突', action: 'resolve_conflict' }],
      }),
      { merge: false, agent: 'resolve_conflict' },
    ],
    [
      'blocked',
      snapshot({
        mergeable: false,
        mergeState: 'blocked',
        mergeConditions: [{ level: 'blocking', text: '需要审批', action: 'handle' }],
      }),
      { merge: false, agent: 'handle' },
    ],
    [
      'checking',
      snapshot({ mergeable: false, mergeState: 'checking' }),
      { merge: false, agent: null },
    ],
    [
      'unknown',
      snapshot({ mergeable: false, mergeState: 'unknown' }),
      { merge: false, agent: null },
    ],
    [
      'merged',
      snapshot({ state: 'merged', mergeable: false, mergeState: 'terminal' }),
      { merge: false, agent: null },
    ],
    [
      'closed',
      snapshot({ state: 'closed', mergeable: false, mergeState: 'terminal' }),
      { merge: false, agent: null },
    ],
  ])('derives the %s action only from the refreshed snapshot', (_name, current, expected) => {
    expect(getPullRequestAction(current)).toEqual(expected)
  })

  it('chooses one highest-priority action when several problems need handling', () => {
    expect(
      getPullRequestAction(
        snapshot({
          mergeable: false,
          mergeState: 'conflict',
          mergeConditions: [
            { level: 'blocking', text: '存在冲突', action: 'resolve_conflict' },
            { level: 'blocking', text: 'CI 有 1 项失败：unit', action: 'fix_ci' },
            { level: 'blocking', text: '源分支落后 main 2 个提交', action: 'update' },
          ],
        }),
      ),
    ).toEqual({ merge: false, agent: 'resolve_conflict' })
  })

  it('builds an actionable comment with URL and current behind context without mentioning anyone', () => {
    expect(
      buildPullRequestAgentPrompt(
        'update',
        {
          href: 'https://github.com/acme/app/pull/42?tab=checks',
          canonicalUrl: 'https://github.com/acme/app/pull/42',
          platform: 'github',
          host: 'github.com',
          repositoryPath: 'acme/app',
          number: 42,
        },
        snapshot({
          mergeConditions: [
            { level: 'warning', text: '源分支落后 main 3 个提交', action: 'update' },
          ],
        }),
      ),
    ).toContain('请处理 https://github.com/acme/app/pull/42：源分支落后 main 3 个提交')
    expect(
      buildPullRequestAgentPrompt(
        'update',
        {
          href: 'https://github.com/acme/app/pull/42',
          canonicalUrl: 'https://github.com/acme/app/pull/42',
          platform: 'github',
          host: 'github.com',
          repositoryPath: 'acme/app',
          number: 42,
        },
        snapshot(),
      ),
    ).not.toContain('mention://')
  })

  it('includes failed CI names in the repair prompt', () => {
    expect(
      buildPullRequestAgentPrompt(
        'fix_ci',
        {
          href: 'https://github.com/acme/app/pull/42',
          canonicalUrl: 'https://github.com/acme/app/pull/42',
          platform: 'github',
          host: 'github.com',
          repositoryPath: 'acme/app',
          number: 42,
        },
        snapshot({
          mergeConditions: [
            {
              level: 'blocking',
              text: 'CI 有 2 项失败：unit、lint',
              action: 'fix_ci',
            },
          ],
        }),
        'example',
        'GPT Sol',
      ),
    ).toContain('CI 有 2 项失败：unit、lint')
  })

  it('includes every actionable problem in one agent prompt', () => {
    const prompt = buildPullRequestAgentPrompt(
      'resolve_conflict',
      pullRequestLink(),
      snapshot({
        mergeable: false,
        mergeState: 'conflict',
        mergeConditions: [
          { level: 'blocking', text: '存在冲突', action: 'resolve_conflict' },
          { level: 'blocking', text: 'CI 有 1 项失败：unit', action: 'fix_ci' },
          { level: 'blocking', text: '源分支落后 main 2 个提交', action: 'update' },
        ],
      }),
      'example',
      'GPT Sol',
    )

    expect(prompt).toContain('存在冲突；CI 有 1 项失败：unit；源分支落后 main 2 个提交')
  })

  it('asks the agent to investigate an unknown state without platform details', () => {
    const prompt = buildPullRequestAgentPrompt(
      'investigate',
      pullRequestLink(),
      snapshot({ mergeable: false, mergeState: 'unknown', mergeConditions: [] }),
      'example',
      'GPT Sol',
    )

    expect(prompt).toContain('平台未提供具体问题说明，请排查当前阻塞原因')
  })

  it('keeps the full title and target-first branch summary readable', async () => {
    client.current = {
      pullRequest: {
        view: vi.fn().mockResolvedValue(
          snapshot({
            title: 'A complete pull request title that must remain visible without truncation',
            head: { label: 'feature/a-very-long-source-branch', sha: '774fdce9988' },
            base: { label: 'develop' },
          }),
        ),
        merge: vi.fn(),
      },
    }
    renderSheet()

    const title = await screen.findByText(
      'A complete pull request title that must remain visible without truncation',
    )
    expect(title).toHaveClass('break-words', 'leading-snug')
    // h2 只放标题；状态在 h2 外的右侧动作组里。
    expect(title.closest('h2')).not.toBeNull()
    expect(title.closest('h2')).not.toHaveTextContent('进行中')
    expect(screen.getByText('进行中')).toHaveClass('shrink-0')
    expect(screen.getByLabelText('分支信息')).toHaveTextContent(
      'develop←feature/a-very-long-source-branch·774fdce',
    )
  })

  it('publishes every successful live snapshot for the comment status projection', async () => {
    const current = {
      ...snapshot({ state: 'closed', mergeable: false, mergeState: 'terminal' }),
      lastRefreshedAt: 2_345,
    }
    const onSnapshotLoaded = vi.fn()
    client.current = {
      pullRequest: { view: vi.fn().mockResolvedValue(current), merge: vi.fn() },
    }

    render(
      <PullRequestDetailSheet
        taskId="repo_1"
        executorAgentId="example"
        onAgentAction={vi.fn()}
        onSnapshotLoaded={onSnapshotLoaded}
        link={{
          href: 'https://github.com/acme/app/pull/42',
          canonicalUrl: 'https://github.com/acme/app/pull/42',
          platform: 'github',
          host: 'github.com',
          repositoryPath: 'acme/app',
          number: 42,
        }}
        open
        onOpenChange={vi.fn()}
      />,
    )

    await waitFor(() =>
      expect(onSnapshotLoaded).toHaveBeenCalledWith(
        expect.objectContaining({ number: 42, repositoryPath: 'acme/app' }),
        current,
      ),
    )
  })

  it('does not reload the platform only because the snapshot listener identity changed', async () => {
    const view = vi.fn().mockResolvedValue(snapshot())
    client.current = { pullRequest: { view, merge: vi.fn() } }
    const props = {
      taskId: 'repo_1',
      executorAgentId: 'example',
      onAgentAction: vi.fn(),
      link: {
        href: 'https://github.com/acme/app/pull/42',
        canonicalUrl: 'https://github.com/acme/app/pull/42',
        platform: 'github',
        host: 'github.com',
        repositoryPath: 'acme/app',
        number: 42,
      },
      open: true,
      onOpenChange: vi.fn(),
    } as const
    const rendered = render(<PullRequestDetailSheet {...props} onSnapshotLoaded={vi.fn()} />)
    await waitFor(() => expect(view).toHaveBeenCalledTimes(1))
    expect(view).toHaveBeenCalledWith({
      taskId: 'repo_1',
      url: 'https://github.com/acme/app/pull/42',
    })

    rendered.rerender(<PullRequestDetailSheet {...props} onSnapshotLoaded={vi.fn()} />)

    await waitFor(() => expect(view).toHaveBeenCalledTimes(1))
  })

  it('uses an amber warning merge action without changing the merge label', async () => {
    client.current = {
      pullRequest: {
        view: vi.fn().mockResolvedValue(
          snapshot({
            mergeConditions: [{ level: 'warning', text: 'CI 有 1 项失败：unit', action: 'fix_ci' }],
          }),
        ),
        merge: vi.fn(),
      },
    }
    renderSheet()

    expect(await screen.findByRole('button', { name: '合并变更' })).toHaveClass('bg-amber-500')
  })

  it('uses whitespace instead of default black divider lines', async () => {
    client.current = {
      pullRequest: {
        view: vi.fn().mockResolvedValue(snapshot()),
        merge: vi.fn(),
      },
    }
    renderSheet()

    const mergeState = await screen.findByText('可以合并')
    expect(mergeState.closest('section')).not.toHaveClass('border-t')
    expect(screen.getByRole('button', { name: '合并变更' }).closest('section')).not.toHaveClass(
      'border-t',
    )
  })

  it('shows merge and Agent update actions when a mergeable PR is behind', async () => {
    client.current = {
      pullRequest: {
        view: vi.fn().mockResolvedValue(
          snapshot({
            mergeConditions: [
              { level: 'warning', text: '源分支落后 main 3 个提交', action: 'update' },
            ],
          }),
        ),
        merge: vi.fn(),
      },
    }
    renderSheet()

    expect(await screen.findByRole('button', { name: '合并变更' })).not.toHaveClass('bg-amber-500')
    expect(screen.getByRole('button', { name: '让智能体更新变更' })).toBeInTheDocument()
    expect(screen.getByText('源分支落后 main 3 个提交').previousElementSibling).toHaveClass(
      'text-muted-foreground',
    )
  })

  it('shows checking as static guidance and offers refresh instead of merge or agent actions', async () => {
    client.current = {
      pullRequest: {
        view: vi.fn().mockResolvedValue(
          snapshot({
            mergeable: false,
            mergeState: 'checking',
            mergeConditions: [{ level: 'pending', text: '平台正在检查是否可合并' }],
          }),
        ),
        merge: vi.fn(),
      },
    }
    renderSheet()

    const status = await screen.findByText('平台正在检查合并状态，请稍后手动刷新')
    expect(status.previousElementSibling).not.toHaveClass('animate-spin')
    expect(screen.getByRole('button', { name: '刷新平台状态' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /合并变更/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '让智能体排查修复' })).toBeInTheDocument()
  })

  it('does not show an Agent action when unknown has no non-success conditions', async () => {
    client.current = {
      pullRequest: {
        view: vi
          .fn()
          .mockResolvedValue(
            snapshot({ mergeable: false, mergeState: 'unknown', mergeConditions: [] }),
          ),
        merge: vi.fn(),
      },
    }
    renderSheet()

    expect(
      await screen.findByText('平台未返回可识别的合并状态，可让智能体排查或手动刷新'),
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /让智能体/ })).not.toBeInTheDocument()
  })

  it('uses the unified Agent label for non-success conditions without an action', async () => {
    client.current = {
      pullRequest: {
        view: vi.fn().mockResolvedValue(
          snapshot({
            mergeable: false,
            mergeState: 'unknown',
            mergeConditions: [{ level: 'warning', text: '平台状态暂不可识别' }],
          }),
        ),
        merge: vi.fn(),
      },
    }
    renderSheet()

    expect(await screen.findByRole('button', { name: '让智能体排查修复' })).toBeInTheDocument()
  })

  it('submits one merge without an executor Session, prevents duplicates, and renders the outcome', async () => {
    const current = snapshot()
    const merge = vi.fn().mockResolvedValue({
      outcome: 'merged',
      cliSucceeded: true,
      cliFailureReason: null,
      snapshot: {
        ...current,
        state: 'merged',
        mergeable: false,
        mergeState: 'terminal',
        mergeConditions: [],
      },
      diagnostic: null,
    })
    client.current = { pullRequest: { view: vi.fn().mockResolvedValue(current), merge } }

    render(
      <PullRequestDetailSheet
        taskId="repo_1"
        executorAgentId={null}
        onAgentAction={vi.fn()}
        link={{
          href: 'https://github.com/acme/app/pull/42',
          canonicalUrl: 'https://github.com/acme/app/pull/42',
          platform: 'github',
          host: 'github.com',
          repositoryPath: 'acme/app',
          number: 42,
        }}
        open
        onOpenChange={vi.fn()}
      />,
    )

    const mergeButton = await screen.findByRole('button', { name: '合并变更' })
    fireEvent.click(mergeButton)
    fireEvent.click(mergeButton)

    await waitFor(() => expect(merge).toHaveBeenCalledTimes(1))
    expect(merge).toHaveBeenCalledWith({
      taskId: 'repo_1',
      url: 'https://github.com/acme/app/pull/42',
    })
    const mergeResult = await screen.findByText('平台已确认合并')
    expect(mergeResult).toBeInTheDocument()
    expect(mergeResult.parentElement).not.toHaveClass('border-t')
    expect(screen.queryByRole('dialog', { name: '确认合并变更' })).not.toBeInTheDocument()
  })

  it('renders a structured not_merged result and its CLI diagnostic', async () => {
    const current = snapshot()
    client.current = {
      pullRequest: {
        view: vi.fn().mockResolvedValue(current),
        merge: vi.fn().mockResolvedValue({
          outcome: 'not_merged',
          cliSucceeded: false,
          cliFailureReason: 'rejected',
          snapshot: current,
          diagnostic: 'branch protection blocked the merge',
        }),
      },
    }
    renderSheet()

    fireEvent.click(await screen.findByRole('button', { name: '合并变更' }))

    expect(await screen.findByText('平台未确认合并')).toBeInTheDocument()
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
            cliSucceeded: true,
            cliFailureReason: null,
            diagnostic: 'platform unavailable',
          }),
        ),
      },
    }
    renderSheet()

    fireEvent.click(await screen.findByRole('button', { name: '合并变更' }))

    expect(await screen.findByText(/CLI 已执行成功，但平台状态刷新失败/)).toBeInTheDocument()
    expect(screen.getByText(/platform unavailable/)).toBeInTheDocument()
    expect(screen.getByText('合并结果未知')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '合并变更' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '刷新平台状态' })).toBeInTheDocument()
  })

  it('keeps terminal details compact even when stale decision fields conflict', async () => {
    client.current = {
      pullRequest: {
        view: vi.fn().mockResolvedValue(
          snapshot({
            state: 'merged',
            mergeable: false,
            mergeState: 'terminal',
            mergeConditions: [],
          }),
        ),
        merge: vi.fn(),
      },
    }
    renderSheet()

    expect(await screen.findByText('已合并')).toBeInTheDocument()
    expect(screen.queryByText('状态未知')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '合并变更' })).not.toBeInTheDocument()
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
        view: vi.fn().mockResolvedValue(
          snapshot({
            mergeable: false,
            mergeState: 'blocked',
            mergeConditions: [
              { level: 'warning', text: '源分支落后 main 2 个提交', action: 'update' },
            ],
          }),
        ),
        merge: vi.fn(),
      },
    }
    render(
      <PullRequestDetailSheet
        taskId="repo_1"
        onAgentAction={onAgentAction}
        link={{
          href: 'https://github.com/acme/app/pull/42?tab=checks',
          canonicalUrl: 'https://github.com/acme/app/pull/42',
          platform: 'github',
          host: 'github.com',
          repositoryPath: 'acme/app',
          number: 42,
        }}
        open
        onOpenChange={vi.fn()}
      />,
    )

    fireEvent.click(await screen.findByRole('button', { name: '让智能体更新变更' }))
    await waitFor(() => expect(onAgentAction).toHaveBeenCalledTimes(1))
    expect(onAgentAction.mock.calls[0][0]).toContain('源分支落后 main 2 个提交')
    expect(onAgentAction.mock.calls[0][0]).not.toContain('mention://')
  })

  it('keeps the agent action usable and mentions nobody when the task has no executor', async () => {
    const onAgentAction = vi.fn().mockResolvedValue(true)
    client.current = {
      pullRequest: {
        view: vi.fn().mockResolvedValue(
          snapshot({
            mergeable: false,
            mergeState: 'conflict',
            mergeConditions: [{ level: 'blocking', text: '存在冲突', action: 'resolve_conflict' }],
          }),
        ),
        merge: vi.fn(),
      },
    }
    render(
      <PullRequestDetailSheet
        taskId="repo_1"
        executorAgentId={null}
        onAgentAction={onAgentAction}
        link={{
          href: 'https://github.com/acme/app/pull/42',
          canonicalUrl: 'https://github.com/acme/app/pull/42',
          platform: 'github',
          host: 'github.com',
          repositoryPath: 'acme/app',
          number: 42,
        }}
        open
        onOpenChange={vi.fn()}
      />,
    )

    const button = await screen.findByRole('button', { name: '让智能体解决冲突' })
    expect(button).toBeEnabled()
    expect(screen.queryByText(/任务未指定执行者/)).not.toBeInTheDocument()
    fireEvent.click(button)
    await waitFor(() => expect(onAgentAction).toHaveBeenCalledTimes(1))
    expect(onAgentAction.mock.calls[0][0]).not.toContain('mention://')
  })

  it('loads PR details without an executor Session', async () => {
    const view = vi.fn().mockResolvedValue(snapshot())
    client.current = { pullRequest: { view, merge: vi.fn() } }
    render(
      <PullRequestDetailSheet
        taskId="repo_1"
        executorAgentId="example"
        onAgentAction={vi.fn()}
        link={{
          href: 'https://github.com/acme/app/pull/42',
          canonicalUrl: 'https://github.com/acme/app/pull/42',
          platform: 'github',
          host: 'github.com',
          repositoryPath: 'acme/app',
          number: 42,
        }}
        open
        onOpenChange={vi.fn()}
      />,
    )
    expect(await screen.findByText('PR')).toBeInTheDocument()
    expect(view).toHaveBeenCalledWith({
      taskId: 'repo_1',
      url: 'https://github.com/acme/app/pull/42',
    })
  })

  it('names the failing computer in view error guidance when known', async () => {
    client.current = {
      pullRequest: {
        view: vi.fn().mockRejectedValue(
          new SdkError('读取平台状态失败', 500, 'PullRequestViewFailed', {
            platform: 'github',
            reason: 'unauthenticated',
            diagnostic: 'token expired',
            executionComputer: {
              computerId: 9,
              name: 'Work MacBook',
              mode: 'global',
              source: 'recent_selection',
            },
          }),
        ),
        merge: vi.fn(),
      },
    }
    renderSheet()

    expect(await screen.findByText('GitHub 尚未登录')).toBeInTheDocument()
    expect(screen.getByText('请在 Work MacBook 上完成 gh 登录。')).toBeInTheDocument()
  })

  it('shows a visible error with retry when listing computers fails', async () => {
    const view = vi.fn().mockResolvedValue(
      snapshot({
        executionComputer: {
          computerId: 22,
          name: 'Work Mac',
          mode: 'global',
          source: 'explicit_selection',
        },
      }),
    )
    const listComputers = vi
      .fn()
      .mockRejectedValueOnce(
        new SdkError('列表获取失败', 500, 'PullRequestComputerListFailed', {
          platform: 'github',
          reason: 'unavailable',
        }),
      )
      .mockResolvedValue({
        recentComputerId: null,
        items: [
          {
            computerId: 11,
            name: 'Office PC',
            platform: 'win32',
            reachability: 'online',
            lastSeenAt: 1,
            enrolled: true,
            recent: false,
          },
        ],
      })
    client.current = { pullRequest: { view, merge: vi.fn(), listComputers } }
    renderSheet()

    await screen.findByText(/由 Work Mac 执行/)
    fireEvent.click(screen.getByRole('button', { name: '更换' }))

    // 选机视图内展示明确错误，而不是无声返回快照
    expect(await screen.findByText('GitHub 暂时无法访问')).toBeInTheDocument()
    expect(screen.getByText(/请在目标电脑检查网络后重试/)).toBeInTheDocument()

    // 点重试：列表成功出现
    fireEvent.click(screen.getByRole('button', { name: /重试/ }))
    expect(await screen.findByRole('button', { name: /Office PC/ })).toBeInTheDocument()
    expect(screen.queryByText('GitHub 暂时无法访问')).not.toBeInTheDocument()
  })

  it('shows the execution computer line with the switch entry on non-mergeable snapshots', async () => {
    client.current = {
      pullRequest: {
        view: vi.fn().mockResolvedValue(
          snapshot({
            mergeable: false,
            mergeState: 'conflict',
            mergeConditions: [{ level: 'blocking', text: '存在冲突', action: 'resolve_conflict' }],
            executionComputer: {
              computerId: 7,
              name: 'Work MacBook',
              mode: 'global',
              source: 'only_online',
            },
          }),
        ),
        merge: vi.fn(),
      },
    }
    renderSheet()

    expect(await screen.findByText('存在冲突')).toBeInTheDocument()
    expect(screen.getByText(/由 Work MacBook 执行/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '更换' })).toBeInTheDocument()
  })

  it('keeps the execution computer line and switch entry on merged snapshots', async () => {
    client.current = {
      pullRequest: {
        view: vi.fn().mockResolvedValue(
          snapshot({
            state: 'merged',
            mergeable: false,
            mergeState: 'terminal',
            executionComputer: {
              computerId: 7,
              name: 'Work MacBook',
              mode: 'global',
              source: 'executor_session',
            },
          }),
        ),
        merge: vi.fn(),
      },
    }
    renderSheet()

    expect(await screen.findByText('已合并')).toBeInTheDocument()
    expect(screen.getByText(/由 Work MacBook 执行/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '更换' })).toBeInTheDocument()
  })

  it('offers the switch entry for executor-session routing as well', async () => {
    client.current = {
      pullRequest: {
        view: vi.fn().mockResolvedValue(
          snapshot({
            executionComputer: {
              computerId: 7,
              name: 'Work MacBook',
              mode: 'session',
              source: 'executor_session',
            },
          }),
        ),
        merge: vi.fn(),
      },
    }
    renderSheet()

    expect(await screen.findByText(/由 Work MacBook 执行/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '更换' })).toBeInTheDocument()
  })

  it('does not auto-retry the merge after switching computers following a merge failure', async () => {
    const merge = vi.fn().mockRejectedValueOnce(
      new SdkError('平台拒绝了本次合并', 400, 'PullRequestMergeFailed', {
        platform: 'github',
        reason: 'rejected',
      }),
    )
    const view = vi
      .fn()
      .mockRejectedValueOnce(
        new SdkError('Select a Computer', 409, 'PullRequestComputerRequired', {
          reason: 'multiple_online',
        }),
      )
      .mockResolvedValueOnce(
        snapshot({
          executionComputer: {
            computerId: 22,
            name: 'Work Mac',
            mode: 'global',
            source: 'explicit_selection',
          },
        }),
      )
      .mockResolvedValue(
        snapshot({
          executionComputer: {
            computerId: 11,
            name: 'Office PC',
            mode: 'global',
            source: 'explicit_selection',
          },
        }),
      )
    client.current = {
      pullRequest: {
        view,
        merge,
        listComputers: vi.fn().mockResolvedValue({
          recentComputerId: null,
          items: [
            {
              computerId: 11,
              name: 'Office PC',
              platform: 'win32',
              reachability: 'online',
              lastSeenAt: 1,
              enrolled: true,
              recent: false,
            },
            {
              computerId: 22,
              name: 'Work Mac',
              platform: 'darwin',
              reachability: 'online',
              lastSeenAt: 2,
              enrolled: true,
              recent: false,
            },
          ],
        }),
      },
    }
    renderSheet()

    await screen.findByText('选择执行电脑')
    fireEvent.click(screen.getByRole('button', { name: /Work Mac/ }))
    expect(await screen.findByText(/由 Work Mac 执行/)).toBeInTheDocument()

    // 第一次合并失败：错误可见，且不算换机
    fireEvent.click(screen.getByRole('button', { name: '合并变更' }))
    expect(await screen.findByText('合并未完成')).toBeInTheDocument()
    const mergeCallsAfterFailure = merge.mock.calls.length

    // 合并失败后点「更换」选另一台电脑：只重放只读 view，不自动重试合并
    fireEvent.click(screen.getByRole('button', { name: '更换' }))
    expect(await screen.findByText('选择执行电脑')).toBeInTheDocument()
    fireEvent.click(screen.getAllByRole('button', { name: /Office PC/ })[0])
    await waitFor(() => expect(view).toHaveBeenCalledTimes(3))
    expect(await screen.findByText(/由 Office PC 执行/)).toBeInTheDocument()
    expect(merge).toHaveBeenCalledTimes(mergeCallsAfterFailure)
    // 失败原因按 PR 保留：换电脑只是刷新，PR 仍进行中，不覆盖上次失败原因
    expect(screen.getByText('合并未完成')).toBeInTheDocument()
    expect(screen.queryByText('选择执行电脑')).not.toBeInTheDocument()
  })

  it('asks the Human to choose an owned Computer and continues the original view', async () => {
    const view = vi
      .fn()
      .mockRejectedValueOnce(
        new SdkError('Select a Computer', 409, 'PullRequestComputerRequired', {
          reason: 'multiple_online',
        }),
      )
      .mockResolvedValueOnce(
        snapshot({
          executionComputer: {
            computerId: 22,
            name: 'Work Mac',
            mode: 'global',
            source: 'explicit_selection',
          },
        }),
      )
    const listComputers = vi.fn().mockResolvedValue({
      recentComputerId: null,
      items: [
        {
          computerId: 11,
          name: 'Offline PC',
          platform: 'win32',
          reachability: 'offline',
          lastSeenAt: 1,
          enrolled: true,
          recent: false,
        },
        {
          computerId: 22,
          name: 'Work Mac',
          platform: 'darwin',
          reachability: 'online',
          lastSeenAt: 2,
          enrolled: true,
          recent: false,
        },
      ],
    })
    client.current = { pullRequest: { view, merge: vi.fn(), listComputers } }
    renderSheet()

    expect(await screen.findByText('选择执行电脑')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Offline PC/ })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: /Work Mac/ }))

    await waitFor(() =>
      expect(view).toHaveBeenLastCalledWith({
        taskId: 'repo_1',
        url: 'https://github.com/acme/app/pull/42',
        computerId: 22,
      }),
    )
    expect(await screen.findByText(/由 Work Mac 执行/)).toBeInTheDocument()
    expect(screen.queryByText('选择执行电脑')).not.toBeInTheDocument()
  })

  it('keeps the merge failure across closing and reopening the drawer', async () => {
    client.current = {
      pullRequest: {
        view: vi.fn().mockResolvedValue(snapshot()),
        merge: vi.fn().mockRejectedValue(
          new SdkError('平台拒绝了本次合并', 400, 'PullRequestMergeFailed', {
            platform: 'github',
            reason: 'rejected',
          }),
        ),
      },
    }
    const link = pullRequestLink()
    const sheet = (open: boolean, currentLink: typeof link | null) => (
      <PullRequestDetailSheet
        taskId="repo_1"
        onAgentAction={vi.fn()}
        onSnapshotLoaded={(l, s) =>
          useTaskStore.getState().recordPullRequestState(l, s.state, s.lastRefreshedAt)
        }
        link={currentLink}
        open={open}
        onOpenChange={vi.fn()}
      />
    )
    const { rerender } = render(sheet(true, link))

    fireEvent.click(await screen.findByRole('button', { name: '合并变更' }))
    expect(await screen.findByText('合并未完成')).toBeInTheDocument()

    rerender(sheet(false, null))
    rerender(sheet(true, link))
    expect(await screen.findByText('合并未完成')).toBeInTheDocument()
  })

  it('records merge begin/success diagnostic lines', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const current = snapshot()
    client.current = {
      pullRequest: {
        view: vi.fn().mockResolvedValue(current),
        merge: vi.fn().mockResolvedValue({
          outcome: 'merged',
          cliSucceeded: true,
          cliFailureReason: null,
          snapshot: {
            ...current,
            state: 'merged',
            mergeable: false,
            mergeState: 'terminal',
            mergeConditions: [],
          },
          diagnostic: null,
        }),
      },
    }
    renderSheet()

    fireEvent.click(await screen.findByRole('button', { name: '合并变更' }))

    await waitFor(() => expect(info).toHaveBeenCalledWith('[pull-request] merge begin'))
    expect(info).toHaveBeenCalledWith('[pull-request] merge success')
    info.mockRestore()
  })

  it('records merge failed when the merge fails', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    client.current = {
      pullRequest: {
        view: vi.fn().mockResolvedValue(snapshot()),
        merge: vi.fn().mockRejectedValue(
          new SdkError('平台拒绝了本次合并', 400, 'PullRequestMergeFailed', {
            platform: 'github',
            reason: 'rejected',
          }),
        ),
      },
    }
    renderSheet()

    fireEvent.click(await screen.findByRole('button', { name: '合并变更' }))

    await waitFor(() => expect(info).toHaveBeenCalledWith('[pull-request] merge failed'))
    expect(info).toHaveBeenCalledWith('[pull-request] merge begin')
    info.mockRestore()
  })

  it('records merge unknown when the outcome is unknown', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    client.current = {
      pullRequest: {
        view: vi.fn().mockResolvedValue(snapshot()),
        merge: vi.fn().mockRejectedValue(new SdkError('结果未知', 0, 'OutcomeUnknown')),
      },
    }
    renderSheet()

    fireEvent.click(await screen.findByRole('button', { name: '合并变更' }))

    await waitFor(() => expect(info).toHaveBeenCalledWith('[pull-request] merge unknown'))
    info.mockRestore()
  })

  it('records merge needs-computer and sheet close on the openComputers path', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    client.current = {
      pullRequest: {
        view: vi.fn().mockResolvedValue(snapshot()),
        merge: vi.fn().mockRejectedValue(
          new SdkError('Select a Computer', 409, 'PullRequestComputerRequired', {
            reason: 'multiple_online',
          }),
        ),
        listComputers: vi.fn().mockResolvedValue({ recentComputerId: null, items: [] }),
      },
    }
    try {
      renderSheet()

      fireEvent.click(await screen.findByRole('button', { name: '合并变更' }))
      await waitFor(() => expect(info).toHaveBeenCalledWith('[pull-request] merge needs-computer'))

      fireEvent.click(await screen.findByRole('button', { name: '去添加一台' }))

      expect(info).toHaveBeenCalledWith('[pull-request] sheet close')
    } finally {
      info.mockRestore()
    }
  })

  it('records sheet open when the controlled open prop becomes true', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    client.current = {
      pullRequest: { view: vi.fn().mockResolvedValue(snapshot()), merge: vi.fn() },
    }
    const link = pullRequestLink()
    const sheet = (open: boolean) => (
      <PullRequestDetailSheet
        taskId="repo_1"
        onAgentAction={vi.fn()}
        link={link}
        open={open}
        onOpenChange={vi.fn()}
      />
    )
    const { rerender } = render(sheet(false))
    expect(info).not.toHaveBeenCalledWith('[pull-request] sheet open')

    rerender(sheet(true))
    await waitFor(() => expect(info).toHaveBeenCalledWith('[pull-request] sheet open'))
    info.mockRestore()
  })

  it('records sheet close on the real close path (parent remounts by key)', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    client.current = {
      pullRequest: { view: vi.fn().mockResolvedValue(snapshot()), merge: vi.fn() },
    }
    const link = pullRequestLink()
    function Harness() {
      const [current, setCurrent] = useState<typeof link | null>(link)
      return (
        <PullRequestDetailSheet
          key={current?.canonicalUrl ?? 'closed'}
          taskId="repo_1"
          onAgentAction={vi.fn()}
          link={current}
          open={current !== null}
          onOpenChange={(open) => {
            if (!open) setCurrent(null)
          }}
        />
      )
    }
    render(<Harness />)

    await waitFor(() => expect(info).toHaveBeenCalledWith('[pull-request] sheet open'))

    fireEvent.keyDown(document, { key: 'Escape', code: 'Escape' })
    await waitFor(() => expect(info).toHaveBeenCalledWith('[pull-request] sheet close'))
    info.mockRestore()
  })
})

function renderSheet(
  link = {
    href: 'https://github.com/acme/app/pull/42',
    canonicalUrl: 'https://github.com/acme/app/pull/42',
    platform: 'github',
    host: 'github.com',
    repositoryPath: 'acme/app',
    number: 42,
  },
) {
  return render(
    <PullRequestDetailSheet
      taskId="repo_1"
      executorAgentId="example"
      onAgentAction={vi.fn()}
      onSnapshotLoaded={(link, snapshot) =>
        useTaskStore
          .getState()
          .recordPullRequestState(link, snapshot.state, snapshot.lastRefreshedAt)
      }
      link={link}
      open
      onOpenChange={vi.fn()}
    />,
  )
}

function pullRequestLink() {
  return {
    href: 'https://github.com/acme/app/pull/42',
    canonicalUrl: 'https://github.com/acme/app/pull/42',
    platform: 'github' as const,
    host: 'github.com',
    repositoryPath: 'acme/app',
    number: 42,
  }
}

function snapshot(overrides: Partial<PullRequestSnapshot> = {}): PullRequestSnapshot {
  return {
    title: 'PR',
    state: 'open',
    author: 'code1',
    isDraft: false,
    head: { label: 'feature', sha: 'abc' },
    base: { label: 'main' },
    updatedAt: 1,
    mergeable: true,
    mergeState: 'mergeable',
    changeSummary: {
      status: 'available',
      commitCount: 2,
      changedFileCount: 5,
      deletedFileCount: 1,
      addedLineCount: 72,
      deletedLineCount: 9,
      lowerBoundFields: [],
    },
    mergeConditions: [{ level: 'success', text: '审查已通过' }],
    lastRefreshedAt: 1_000,
    ...overrides,
  }
}
