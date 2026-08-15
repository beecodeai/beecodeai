import { describe, expect, it } from 'vitest'
import { aggregateComputerHealth } from '@/pages/tasks/system-health'
import type { ComputerHealthEntry } from '@/services/computer-store'

const computer = (id: string) => ({
  id,
  displayName: id,
  deletedAt: null,
  createdAt: 1,
  updatedAt: 1,
})
const entry = (overrides: Partial<ComputerHealthEntry>): ComputerHealthEntry => ({
  reachability: 'online',
  resource: {} as ComputerHealthEntry['resource'],
  health: { level: 'ok', text: '运行正常' },
  error: null,
  fetchedAt: 1,
  loading: false,
  ...overrides,
})

describe('aggregateComputerHealth', () => {
  it('uses critical, unavailable, busy priority and returns every Computer tied at the top', () => {
    const result = aggregateComputerHealth(
      [computer('critical-a'), computer('critical-b'), computer('offline'), computer('busy')],
      {
        'critical-a': entry({ health: { level: 'critical', text: '内存高压' } }),
        'critical-b': entry({ health: { level: 'critical', text: '磁盘不足' } }),
        offline: entry({ reachability: 'offline', error: '电脑离线' }),
        busy: entry({ health: { level: 'busy', text: '资源紧张' } }),
      },
      true,
    )

    expect(result).toMatchObject({
      level: 'critical',
      computerIds: ['critical-a', 'critical-b'],
      lastKnown: false,
    })
  })

  it('keeps offline distinct from resource critical and hides normal last-known data', () => {
    expect(
      aggregateComputerHealth(
        [computer('offline'), computer('busy')],
        {
          offline: entry({ reachability: 'offline', error: '电脑离线' }),
          busy: entry({ health: { level: 'busy', text: '资源紧张' } }),
        },
        true,
      ),
    ).toMatchObject({ level: 'unavailable', computerIds: ['offline'], text: '电脑离线' })

    expect(aggregateComputerHealth([computer('ok')], { ok: entry({}) }, false)).toBeNull()
  })

  it('marks an abnormal snapshot as last-known while Server is disconnected', () => {
    expect(
      aggregateComputerHealth(
        [computer('busy')],
        { busy: entry({ health: { level: 'busy', text: '资源紧张' } }) },
        false,
      ),
    ).toMatchObject({ level: 'busy', computerIds: ['busy'], lastKnown: true })
  })
})
