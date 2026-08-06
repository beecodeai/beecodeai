/**
 * 单元测试 — env-config (v4.2)
 *
 * daemon 可调参数从环境变量读取，带默认值与基本校验：
 *  - BEECODEAI_IDLE_TIMEOUT_MS：idle 自动关闭超时，默认 24h，可为 0（禁用）
 *
 * 非法值（非整数 / 越界）→ 警告并回退默认值。
 */

import { afterEach, describe, expect, it } from 'vitest'
import {
  DEPLOY_ENV,
  DEPLOY_PORT,
  getAutoFollowUpIntervalMs,
  getAutoFollowUpSchedulerIntervalMs,
  getIdleTimeoutMs,
  getRecurringSchedulerIntervalMs,
  getTaskDataTtlMs,
  isRecurringSchedulerEnabled,
  isTaskBtrfsSubvolumesEnabled,
  isWorkdirCacheEnabled,
} from '../../src/env-config'

const DEFAULT_IDLE_TIMEOUT_MS = 24 * 60 * 60_000

function withEnv(name: string, value: string | undefined, fn: () => void): void {
  const prev = process.env[name]
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
  try {
    fn()
  } finally {
    if (prev === undefined) delete process.env[name]
    else process.env[name] = prev
  }
}

afterEach(() => {
  delete process.env.BEECODEAI_IDLE_TIMEOUT_MS
  delete process.env.BEECODEAI_RECURRING_SCHEDULER_ENABLED
  delete process.env.BEECODEAI_RECURRING_SCHEDULER_INTERVAL_MS
  delete process.env.BEECODEAI_AUTO_FOLLOW_UP_INTERVAL_MS
  delete process.env.BEECODEAI_AUTO_FOLLOW_UP_SCHEDULER_INTERVAL_MS
  delete process.env.BEECODEAI_TASK_BTRFS_SUBVOLUMES_ENABLED
  delete process.env.BEECODEAI_TASK_DATA_TTL_MS
  delete process.env.BEECODEAI_WORKDIR_CACHE_ENABLED
})

describe('isWorkdirCacheEnabled', () => {
  it('defaults to enabled when env is unset or empty', () => {
    withEnv('BEECODEAI_WORKDIR_CACHE_ENABLED', undefined, () => {
      expect(isWorkdirCacheEnabled()).toBe(true)
    })
    withEnv('BEECODEAI_WORKDIR_CACHE_ENABLED', '', () => {
      expect(isWorkdirCacheEnabled()).toBe(true)
    })
  })

  it('accepts explicit true-like values', () => {
    for (const value of ['1', 'true', 'TRUE', 'on', 'yes']) {
      withEnv('BEECODEAI_WORKDIR_CACHE_ENABLED', value, () => {
        expect(isWorkdirCacheEnabled()).toBe(true)
      })
    }
  })

  it('disables the cache for explicit false-like values', () => {
    for (const value of ['0', 'false', 'FALSE', 'off', 'no']) {
      withEnv('BEECODEAI_WORKDIR_CACHE_ENABLED', value, () => {
        expect(isWorkdirCacheEnabled()).toBe(false)
      })
    }
  })

  it('keeps the default enabled for invalid values', () => {
    withEnv('BEECODEAI_WORKDIR_CACHE_ENABLED', 'invalid', () => {
      expect(isWorkdirCacheEnabled()).toBe(true)
    })
  })
})

describe('getIdleTimeoutMs', () => {
  it('returns default 24h when env unset', () => {
    withEnv('BEECODEAI_IDLE_TIMEOUT_MS', undefined, () => {
      expect(getIdleTimeoutMs()).toBe(DEFAULT_IDLE_TIMEOUT_MS)
    })
  })

  it('returns parsed value when env is a valid positive int', () => {
    withEnv('BEECODEAI_IDLE_TIMEOUT_MS', '60000', () => {
      expect(getIdleTimeoutMs()).toBe(60_000)
    })
  })

  it('returns 0 when explicitly set to 0 (disables idle TTL)', () => {
    withEnv('BEECODEAI_IDLE_TIMEOUT_MS', '0', () => {
      expect(getIdleTimeoutMs()).toBe(0)
    })
  })

  it('falls back to default when env is negative', () => {
    withEnv('BEECODEAI_IDLE_TIMEOUT_MS', '-1', () => {
      expect(getIdleTimeoutMs()).toBe(DEFAULT_IDLE_TIMEOUT_MS)
    })
  })

  it('falls back to default when env is non-numeric', () => {
    withEnv('BEECODEAI_IDLE_TIMEOUT_MS', 'soon', () => {
      expect(getIdleTimeoutMs()).toBe(DEFAULT_IDLE_TIMEOUT_MS)
    })
  })
})

describe('isRecurringSchedulerEnabled', () => {
  it('默认未设置时返回 false', () => {
    withEnv('BEECODEAI_RECURRING_SCHEDULER_ENABLED', undefined, () => {
      expect(isRecurringSchedulerEnabled()).toBe(false)
    })
  })

  it('设置为 "1" 时返回 true', () => {
    withEnv('BEECODEAI_RECURRING_SCHEDULER_ENABLED', '1', () => {
      expect(isRecurringSchedulerEnabled()).toBe(true)
    })
  })

  it('设置为 "true" 时返回 true', () => {
    withEnv('BEECODEAI_RECURRING_SCHEDULER_ENABLED', 'true', () => {
      expect(isRecurringSchedulerEnabled()).toBe(true)
    })
  })

  it('设置为其他值时返回 false', () => {
    withEnv('BEECODEAI_RECURRING_SCHEDULER_ENABLED', 'yes', () => {
      expect(isRecurringSchedulerEnabled()).toBe(false)
    })
  })

  it('设置为 "0" 时返回 false', () => {
    withEnv('BEECODEAI_RECURRING_SCHEDULER_ENABLED', '0', () => {
      expect(isRecurringSchedulerEnabled()).toBe(false)
    })
  })
})

describe('getRecurringSchedulerIntervalMs', () => {
  it('默认 30000ms', () => {
    withEnv('BEECODEAI_RECURRING_SCHEDULER_INTERVAL_MS', undefined, () => {
      expect(getRecurringSchedulerIntervalMs()).toBe(30_000)
    })
  })

  it('返回自定义值', () => {
    withEnv('BEECODEAI_RECURRING_SCHEDULER_INTERVAL_MS', '10000', () => {
      expect(getRecurringSchedulerIntervalMs()).toBe(10_000)
    })
  })

  it('非法值回退默认', () => {
    withEnv('BEECODEAI_RECURRING_SCHEDULER_INTERVAL_MS', 'abc', () => {
      expect(getRecurringSchedulerIntervalMs()).toBe(30_000)
    })
  })

  it('小于 1 回退默认', () => {
    withEnv('BEECODEAI_RECURRING_SCHEDULER_INTERVAL_MS', '0', () => {
      expect(getRecurringSchedulerIntervalMs()).toBe(30_000)
    })
  })
})

describe('auto follow-up intervals', () => {
  it('defaults to 15 minutes with a 30 second scan interval', () => {
    expect(getAutoFollowUpIntervalMs()).toBe(15 * 60_000)
    expect(getAutoFollowUpSchedulerIntervalMs()).toBe(30_000)
  })

  it('uses valid runtime overrides and rejects non-positive values', () => {
    withEnv('BEECODEAI_AUTO_FOLLOW_UP_INTERVAL_MS', '60000', () => {
      expect(getAutoFollowUpIntervalMs()).toBe(60_000)
    })
    withEnv('BEECODEAI_AUTO_FOLLOW_UP_SCHEDULER_INTERVAL_MS', '5000', () => {
      expect(getAutoFollowUpSchedulerIntervalMs()).toBe(5_000)
    })
    withEnv('BEECODEAI_AUTO_FOLLOW_UP_INTERVAL_MS', '0', () => {
      expect(getAutoFollowUpIntervalMs()).toBe(15 * 60_000)
    })
  })
})

describe('isTaskBtrfsSubvolumesEnabled', () => {
  it('defaults to enabled and accepts explicit false-like values as disabled', () => {
    withEnv('BEECODEAI_TASK_BTRFS_SUBVOLUMES_ENABLED', undefined, () => {
      expect(isTaskBtrfsSubvolumesEnabled()).toBe(true)
    })
    withEnv('BEECODEAI_TASK_BTRFS_SUBVOLUMES_ENABLED', '1', () => {
      expect(isTaskBtrfsSubvolumesEnabled()).toBe(true)
    })
    withEnv('BEECODEAI_TASK_BTRFS_SUBVOLUMES_ENABLED', 'true', () => {
      expect(isTaskBtrfsSubvolumesEnabled()).toBe(true)
    })
    withEnv('BEECODEAI_TASK_BTRFS_SUBVOLUMES_ENABLED', 'yes', () => {
      expect(isTaskBtrfsSubvolumesEnabled()).toBe(false)
    })
    withEnv('BEECODEAI_TASK_BTRFS_SUBVOLUMES_ENABLED', 'false', () => {
      expect(isTaskBtrfsSubvolumesEnabled()).toBe(false)
    })
  })
})

describe('getTaskDataTtlMs', () => {
  it('defaults closed Task data retention to 3 days', () => {
    withEnv('BEECODEAI_TASK_DATA_TTL_MS', undefined, () => {
      expect(getTaskDataTtlMs()).toBe(3 * 24 * 60 * 60_000)
    })
  })
})

describe('v5 deployment defaults', () => {
  it('uses isolated v5 environment and port', () => {
    expect(DEPLOY_ENV).toBe('v5')
    expect(DEPLOY_PORT).toBe(9689)
  })
})
