import { describe, expect, it } from 'vitest'
import type { TaskResponse } from '@/lib/schemas/tasks-api'
import { fromApi, preserveDetailFields, preserveParentTitle } from '@/services/task-store-types'

const base: TaskResponse = {
  id: 3,
  repoId: 1,
  title: 'Child',
  status: 'open',
  agentIds: [],
  workflowStage: 'discussing',
  lastEventId: 1,
  createdAt: 1,
  updatedAt: 1,
  closedAt: null,
}

describe('parent title mapping', () => {
  it('maps parentTaskId and parentTitle from task/get', () => {
    const config = fromApi({ ...base, parentTaskId: 5, parentTitle: '父任务' })
    expect(config.parentTaskId).toBe(5)
    expect(config.parentTitle).toBe('父任务')
  })

  it('defaults parentTaskId and parentTitle when absent (task/list)', () => {
    const config = fromApi(base)
    expect(config.parentTaskId).toBeNull()
    expect(config.parentTitle).toBeNull()
  })

  it('keeps parentTitle when a list snapshot omits it for the same parent', () => {
    const prev = fromApi({ ...base, parentTaskId: 5, parentTitle: '父任务' })
    const next = fromApi({ ...base, parentTaskId: 5 })
    expect(preserveParentTitle(next, prev).parentTitle).toBe('父任务')
  })

  it('drops parentTitle when the parent changed or was removed', () => {
    const prev = fromApi({ ...base, parentTaskId: 5, parentTitle: '父任务' })
    expect(preserveParentTitle(fromApi({ ...base, parentTaskId: 6 }), prev).parentTitle).toBeNull()
    expect(preserveParentTitle(fromApi(base), prev).parentTitle).toBeNull()
  })
})

describe('preserveDetailFields', () => {
  it('keeps a loaded description when a list snapshot omits it', () => {
    const prev = fromApi({ ...base, description: '详情描述' })
    const next = fromApi(base) // task/list 不返回 description
    expect(next.description).toBeUndefined()
    expect(preserveDetailFields(next, prev).description).toBe('详情描述')
  })

  it('keeps an explicit empty description instead of falling back to the old value', () => {
    const prev = fromApi({ ...base, description: '旧描述' })
    const next = fromApi({ ...base, description: '' })
    expect(preserveDetailFields(next, prev).description).toBe('')
  })

  it('still preserves parentTitle for the same parent', () => {
    const prev = fromApi({ ...base, parentTaskId: 5, parentTitle: '父任务' })
    const next = fromApi({ ...base, parentTaskId: 5 })
    expect(preserveDetailFields(next, prev).parentTitle).toBe('父任务')
  })

  it('keeps loaded pullRequestLinks when a list snapshot omits description', () => {
    const link = {
      href: 'https://github.com/acme/app/pull/42',
      canonicalUrl: 'https://github.com/acme/app/pull/42',
      platform: 'github',
      host: 'github.com',
      repositoryPath: 'acme/app',
      number: 42,
    }
    const prev = fromApi({
      ...base,
      description: '详情描述：[PR](https://github.com/acme/app/pull/42)',
      pullRequestLinks: [link],
    })
    const next = fromApi(base) // task/list 不返回 description / pullRequestLinks
    expect(preserveDetailFields(next, prev).pullRequestLinks).toEqual([link])
  })

  it('takes the new response pullRequestLinks when the snapshot returns description', () => {
    const link = {
      href: 'https://github.com/acme/app/pull/42',
      canonicalUrl: 'https://github.com/acme/app/pull/42',
      platform: 'github',
      host: 'github.com',
      repositoryPath: 'acme/app',
      number: 42,
    }
    const prev = fromApi({
      ...base,
      description: '旧描述：[PR](https://github.com/acme/app/pull/42)',
      pullRequestLinks: [link],
    })
    // 详情响应带新描述且不再含链接 → 以本次为准，清空旧 links
    const next = fromApi({ ...base, description: '新描述，无链接' })
    expect(preserveDetailFields(next, prev).pullRequestLinks).toBeUndefined()
  })
})
