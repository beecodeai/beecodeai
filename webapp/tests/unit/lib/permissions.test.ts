import { describe, expect, it } from 'vitest'
import {
  canDeleteCredential,
  canGovernRepo,
  canGovernTeam,
  canManageCredential,
} from '@/lib/permissions'

const owner = { id: 1, isSuperAdmin: false }
const member = { id: 2, isSuperAdmin: false }
const superAdmin = { id: 9, isSuperAdmin: true }

describe('canGovernTeam', () => {
  it('owner 与超管可治理，成员与未知团队不可', () => {
    expect(canGovernTeam({ ownerUserId: 1 }, owner)).toBe(true)
    expect(canGovernTeam({ ownerUserId: 1 }, member)).toBe(false)
    expect(canGovernTeam({ ownerUserId: 1 }, superAdmin)).toBe(true)
    expect(canGovernTeam(undefined, member)).toBe(false)
    expect(canGovernTeam({ ownerUserId: 1 }, null)).toBe(false)
  })
})

describe('canGovernRepo', () => {
  const teams = [
    { id: 1, ownerUserId: 1 },
    { id: 2, ownerUserId: 2 },
  ]

  it('按所属团队 owner 判定', () => {
    expect(canGovernRepo({ teamId: 1 }, teams, owner)).toBe(true)
    expect(canGovernRepo({ teamId: 2 }, teams, owner)).toBe(false)
    expect(canGovernRepo({ teamId: 2 }, teams, member)).toBe(true)
  })

  it('超管先短路，不依赖团队列表是否已加载', () => {
    expect(canGovernRepo({ teamId: 99 }, [], superAdmin)).toBe(true)
  })

  it('团队列表未就绪时非超管按不可治理处理', () => {
    expect(canGovernRepo({ teamId: 1 }, [], owner)).toBe(false)
  })
})

describe('canManageCredential', () => {
  it('任务凭证只读', () => {
    expect(canManageCredential({ scope: 'task', ownerUserId: null, frozen: false }, owner)).toBe(
      false,
    )
  })

  it('个人凭证仅本人可管理；超管不受 owner 限制', () => {
    expect(canManageCredential({ scope: 'personal', ownerUserId: 1, frozen: false }, owner)).toBe(
      true,
    )
    expect(canManageCredential({ scope: 'personal', ownerUserId: 2, frozen: false }, owner)).toBe(
      false,
    )
    expect(
      canManageCredential({ scope: 'personal', ownerUserId: 2, frozen: false }, superAdmin),
    ).toBe(true)
  })

  it('团队凭证按可见即成员处理；冻结后非超管不可管理', () => {
    expect(canManageCredential({ scope: 'team', ownerUserId: null, frozen: false }, member)).toBe(
      true,
    )
    expect(canManageCredential({ scope: 'team', ownerUserId: null, frozen: true }, member)).toBe(
      false,
    )
    expect(
      canManageCredential({ scope: 'team', ownerUserId: null, frozen: true }, superAdmin),
    ).toBe(true)
  })

  it('未登录不可管理', () => {
    expect(canManageCredential({ scope: 'team', ownerUserId: null, frozen: false }, null)).toBe(
      false,
    )
  })
})

describe('canDeleteCredential', () => {
  it('任务凭证有访问权即可删除', () => {
    expect(canDeleteCredential({ scope: 'task', ownerUserId: null, frozen: false }, owner)).toBe(
      true,
    )
  })

  it('非任务凭证同可管理；冻结后非超管不可删除', () => {
    expect(canDeleteCredential({ scope: 'personal', ownerUserId: 1, frozen: false }, owner)).toBe(
      true,
    )
    expect(canDeleteCredential({ scope: 'personal', ownerUserId: 1, frozen: true }, owner)).toBe(
      false,
    )
    expect(
      canDeleteCredential({ scope: 'personal', ownerUserId: 2, frozen: true }, superAdmin),
    ).toBe(true)
  })
})
