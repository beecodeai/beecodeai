import { fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AuditEvent, AuditListResponse } from '@/lib/schemas/audit-api'
import { SdkError } from '@/lib/sdk/errors'
import type { HumanUser } from '@/lib/sdk/modules/auth'

const list = vi.fn()
const methods = vi.fn()
const runtime = { user: null as HumanUser | null }

vi.mock('@/app/app-controller', () => ({ useAppRuntime: () => runtime }))
vi.mock('@/services/agent-client', () => ({ getClient: () => ({ audit: { list, methods } }) }))

import {
  AuditLogPage,
  actorPrimary,
  diffRows,
  groupAuditActions,
  targetPrimary,
} from '@/pages/audit-log'
import { defaultFilters, useAuditStore } from '@/services/audit-store'

const SUPER: HumanUser = {
  id: 1,
  account: 'owner@example.test',
  displayName: 'Owner',
  status: 'active',
  isSuperAdmin: true,
  createdAt: 1,
  updatedAt: 1,
}
const MEMBER: HumanUser = { ...SUPER, id: 2, account: 'member@example.test', isSuperAdmin: false }

function event(overrides: Partial<AuditEvent> = {}): AuditEvent {
  return {
    id: 1,
    createdAt: new Date(2026, 9, 2, 12, 40).getTime(),
    actorType: 'user',
    actorUserId: 1,
    actorAgentId: null,
    actorTaskId: null,
    actorName: '张三',
    action: 'repo/create',
    targetType: 'repo',
    targetId: '5',
    targetName: '我的任务',
    outcome: 'success',
    errorCode: null,
    errorMessage: null,
    sourceIp: null,
    before: null,
    after: null,
    requestId: null,
    ...overrides,
  }
}

function response(overrides: Partial<AuditListResponse> = {}): AuditListResponse {
  return { items: [event()], nextCursor: null, hasMore: false, total: 1, ...overrides }
}

function renderPage() {
  return render(
    <MemoryRouter>
      <AuditLogPage />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  list.mockReset()
  useAuditStore.getState().reset()
  runtime.user = SUPER
})

afterEach(() => {
  useAuditStore.getState().reset()
})

describe('AuditLogPage states', () => {
  it('renders the no-permission state for a non-superadmin without querying', () => {
    runtime.user = MEMBER
    renderPage()
    expect(screen.getByText('你没有权限查看审计日志')).toBeInTheDocument()
    expect(list).not.toHaveBeenCalled()
  })

  it('renders the empty state for a superadmin', async () => {
    list.mockResolvedValue(response({ items: [], total: 0 }))
    renderPage()
    expect(await screen.findByText('暂无审计记录')).toBeInTheDocument()
  })

  it('renders the action as title and the actor · target subtitle', async () => {
    list.mockResolvedValue(response())
    renderPage()
    expect(await screen.findByText('repo/create')).toBeInTheDocument()
    expect(screen.getByText('张三 · 我的任务')).toBeInTheDocument()
    expect(screen.getByText('成功')).toBeInTheDocument()
  })

  it('renders the server 403 as the no-permission state', async () => {
    list.mockRejectedValue(
      new SdkError('Superadmin permission is required', 403, 'PermissionDenied'),
    )
    renderPage()
    expect(await screen.findByText('你没有权限查看审计日志')).toBeInTheDocument()
  })

  it('distinguishes 筛选无结果 from 暂无审计记录', async () => {
    list.mockResolvedValue(response({ items: [], total: 0 }))
    useAuditStore.setState({ filters: { ...defaultFilters(), action: 'auth/login' } })
    renderPage()
    expect(await screen.findByText('没有符合条件的记录')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '清空筛选' })).toBeInTheDocument()
  })

  it('shows 加载更多 only while there are more pages', async () => {
    list.mockResolvedValue(response({ hasMore: true, nextCursor: 'c1' }))
    renderPage()
    expect(await screen.findByText('加载更多')).toBeInTheDocument()
  })

  it('filter picker has a single 返回 entry (footer only, no header back arrow)', async () => {
    list.mockResolvedValue(response())
    renderPage()
    await screen.findByText('repo/create')
    fireEvent.click(screen.getByRole('button', { name: '筛选' }))
    fireEvent.click(await screen.findByRole('button', { name: '全部操作人' }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getAllByRole('button', { name: '返回' })).toHaveLength(1)
  })
})

describe('audit formatting helpers', () => {
  it('turns xxxChanged:true into field + 已变更', () => {
    const rows = diffRows(
      event({ before: { name: '旧密钥' }, after: { name: '生产环境密钥', envTextChanged: true } }),
    )
    expect(rows).toEqual([
      { field: 'envText', before: '—', after: '已变更' },
      { field: 'name', before: '旧密钥', after: '生产环境密钥' },
    ])
  })

  it('falls back for anonymous and id-only actors/targets', () => {
    expect(
      actorPrimary(event({ actorType: 'anonymous', actorUserId: null, actorName: null })),
    ).toBe('未知用户')
    expect(actorPrimary(event({ actorName: null, actorUserId: 8 }))).toBe('用户 #8')
    expect(targetPrimary(event({ targetName: null, targetType: 'repo', targetId: '5' }))).toBe(
      'repo #5',
    )
    expect(
      targetPrimary(event({ targetName: null, targetType: 'user', targetId: 'a@b.test' })),
    ).toBe('a@b.test')
  })
})

describe('groupAuditActions', () => {
  const actions = [
    { method: 'auth/login', domain: 'account', targetType: 'user' },
    { method: 'repo/create', domain: 'repo', targetType: 'repo' },
    { method: 'search/rebuild', domain: 'system', targetType: 'searchRebuild' },
  ] as const

  it('keeps server order across domains and groups by domain', () => {
    expect(groupAuditActions(actions, '').map((group) => group.domain)).toEqual([
      'account',
      'repo',
      'system',
    ])
    expect(groupAuditActions(actions, '')[2]).toEqual({
      domain: 'system',
      label: '系统运维',
      actions: [actions[2]],
    })
  })

  it('filters by method and by domain label', () => {
    expect(groupAuditActions(actions, 'search/rebuild')).toEqual([
      { domain: 'system', label: '系统运维', actions: [actions[2]] },
    ])
    expect(groupAuditActions(actions, '代码库')).toEqual([
      { domain: 'repo', label: '代码库', actions: [actions[1]] },
    ])
    expect(groupAuditActions(actions, 'nothing')).toEqual([])
  })
})
