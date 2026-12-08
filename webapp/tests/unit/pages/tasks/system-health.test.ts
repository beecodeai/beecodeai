import { describe, expect, it } from 'vitest'
import { aggregateComputerHealth } from '@/pages/tasks/system-health'
import type { ComputerHealthEntry } from '@/services/computer-store'

const computer = (id: string, reachability: 'unknown' | 'online' | 'offline' = 'online') => ({
  id,
  displayName: id,
  reachability,
  deletedAt: null,
  createdAt: 1,
  updatedAt: 1,
})
const entry = (overrides: Partial<ComputerHealthEntry>): ComputerHealthEntry => ({
  reachability: 'online',
  resource: {} as ComputerHealthEntry['resource'],
  health: { level: 'ok', text: '运行正常', issueKeys: [] },
  errorCode: null,
  error: null,
  fetchedAt: 1,
  loading: false,
  ...overrides,
})

describe('aggregateComputerHealth 首页告警范围', () => {
  it('只合并命中严重键的在线电脑，取最高档并返回全部并列电脑', () => {
    const result = aggregateComputerHealth(
      [computer('disk-a'), computer('disk-b'), computer('offline'), computer('tight')],
      {
        'disk-a': entry({
          health: { level: 'critical', text: '磁盘不足', issueKeys: ['disk-full'] },
        }),
        'disk-b': entry({
          health: { level: 'critical', text: '磁盘不足', issueKeys: ['disk-full'] },
        }),
        offline: entry({ reachability: 'offline', error: '电脑离线' }),
        tight: entry({ health: { level: 'busy', text: '磁盘紧张', issueKeys: ['disk-tight'] } }),
      },
      true,
    )

    expect(result).toEqual({
      level: 'critical',
      text: '2 台电脑严重',
      computerIds: ['disk-a', 'disk-b'],
    })
  })

  it('服务端已判定离线的电脑，旧快照里的严重问题也不产生三角', () => {
    expect(
      aggregateComputerHealth(
        [computer('went-offline', 'offline')],
        {
          'went-offline': entry({
            health: { level: 'critical', text: '磁盘不足', issueKeys: ['disk-full'] },
          }),
        },
        true,
      ),
    ).toBeNull()
  })

  it('离线 / 探测失败不再产生三角', () => {
    expect(
      aggregateComputerHealth(
        [computer('offline'), computer('error')],
        {
          offline: entry({ reachability: 'offline', error: '电脑离线' }),
          error: entry({ reachability: 'error', error: '状态异常' }),
        },
        true,
      ),
    ).toBeNull()
  })

  it('非首页范围的 critical（会话被压制 / PSI 高压）不产生三角', () => {
    expect(
      aggregateComputerHealth(
        [computer('a'), computer('b')],
        {
          a: entry({
            health: {
              level: 'critical',
              text: '1 个对话正被系统压制',
              issueKeys: ['sessions-throttled'],
            },
          }),
          b: entry({
            health: { level: 'critical', text: '内存高压', issueKeys: ['memory-pressure'] },
          }),
        },
        true,
      ),
    ).toBeNull()
  })

  it('服务器断开不显示三角（与线框状态 6 一致）', () => {
    expect(
      aggregateComputerHealth(
        [computer('a')],
        {
          a: entry({ health: { level: 'critical', text: '磁盘不足', issueKeys: ['disk-full'] } }),
        },
        false,
      ),
    ).toBeNull()
  })

  it('磁盘紧张为黄色档，多台合并为「N 台电脑紧张」', () => {
    const result = aggregateComputerHealth(
      [computer('a'), computer('b')],
      {
        a: entry({ health: { level: 'busy', text: '磁盘紧张', issueKeys: ['disk-tight'] } }),
        b: entry({ health: { level: 'busy', text: '磁盘紧张', issueKeys: ['disk-tight'] } }),
      },
      true,
    )

    expect(result).toEqual({ level: 'busy', text: '2 台电脑紧张', computerIds: ['a', 'b'] })
  })

  it('BTRFS 元数据沿用 deriveHealth.level：busy 判黄、critical 判红', () => {
    const busy = aggregateComputerHealth(
      [computer('a')],
      {
        a: entry({
          health: {
            level: 'busy',
            text: 'BTRFS 元数据安全余量偏低',
            issueKeys: ['btrfs-metadata'],
          },
        }),
      },
      true,
    )
    expect(busy).toEqual({
      level: 'busy',
      text: 'BTRFS 元数据安全余量偏低',
      computerIds: ['a'],
    })

    const critical = aggregateComputerHealth(
      [computer('a')],
      {
        a: entry({
          health: {
            level: 'critical',
            text: 'BTRFS 元数据安全余量不足',
            issueKeys: ['btrfs-metadata'],
          },
        }),
      },
      true,
    )
    expect(critical?.level).toBe('critical')
  })
})
