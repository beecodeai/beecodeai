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
  getIdleTimeoutMs,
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
  delete process.env.BEECODEAI_TASK_BTRFS_SUBVOLUMES_ENABLED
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

describe('v6 deployment defaults', () => {
  it('uses isolated v6 environment and port', () => {
    expect(DEPLOY_ENV).toBe('v6')
    expect(DEPLOY_PORT).toBe(9690)
  })
})
