/**
 * 单元测试 — env-config (v4.2)
 *
 * daemon 可调参数从环境变量读取，带默认值与基本校验：
 *  - BEECODEAI_KEEP_RECENT_TURNS：buffer 保留最近 N turn，默认 2，必须 >= 1
 *  - BEECODEAI_IDLE_TIMEOUT_MS：idle 自动关闭超时，默认 24h，可为 0（禁用）
 *
 * 非法值（非整数 / 越界）→ 警告并回退默认值。
 */

import { afterEach, describe, expect, it } from 'vitest'
import {
  getIdleTimeoutMs,
  getKeepRecentTurns,
  getRecurringSchedulerIntervalMs,
  isRecurringSchedulerEnabled,
} from '../../src/env-config'

const DEFAULT_KEEP_RECENT_TURNS = 2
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
  delete process.env.BEECODEAI_KEEP_RECENT_TURNS
  delete process.env.BEECODEAI_IDLE_TIMEOUT_MS
  delete process.env.BEECODEAI_RECURRING_SCHEDULER_ENABLED
  delete process.env.BEECODEAI_RECURRING_SCHEDULER_INTERVAL_MS
})

describe('getKeepRecentTurns', () => {
  it('returns default 2 when env unset', () => {
    withEnv('BEECODEAI_KEEP_RECENT_TURNS', undefined, () => {
      expect(getKeepRecentTurns()).toBe(DEFAULT_KEEP_RECENT_TURNS)
    })
  })

  it('returns parsed value when env is a valid positive int', () => {
    withEnv('BEECODEAI_KEEP_RECENT_TURNS', '5', () => {
      expect(getKeepRecentTurns()).toBe(5)
    })
  })

  it('falls back to default when env is non-numeric', () => {
    withEnv('BEECODEAI_KEEP_RECENT_TURNS', 'abc', () => {
      expect(getKeepRecentTurns()).toBe(DEFAULT_KEEP_RECENT_TURNS)
    })
  })

  it('falls back to default when env is 0 (must be >= 1)', () => {
    withEnv('BEECODEAI_KEEP_RECENT_TURNS', '0', () => {
      expect(getKeepRecentTurns()).toBe(DEFAULT_KEEP_RECENT_TURNS)
    })
  })

  it('falls back to default when env is a non-integer', () => {
    withEnv('BEECODEAI_KEEP_RECENT_TURNS', '2.5', () => {
      expect(getKeepRecentTurns()).toBe(DEFAULT_KEEP_RECENT_TURNS)
    })
  })

  it('falls back to default when env is empty string', () => {
    withEnv('BEECODEAI_KEEP_RECENT_TURNS', '', () => {
      expect(getKeepRecentTurns()).toBe(DEFAULT_KEEP_RECENT_TURNS)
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
