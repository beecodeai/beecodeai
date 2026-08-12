/**
 * src/resources/utils.ts 单元测试
 */
import { describe, expect, it } from 'vitest'

// 直接导入源码函数——纯函数，不需要 mock
import {
  detectDelegatedRoot,
  enableSubtreeControl,
  parseCpuStat,
  parseIoStat,
  parseMemoryCurrent,
  parsePidsCurrent,
  safeSessionId,
} from '../../src/resources/utils'

describe('safeSessionId', () => {
  it('replaces non-alphanumeric characters with hyphens', () => {
    expect(safeSessionId('abc123-def_456')).toBe('abc123-def_456')
    expect(safeSessionId('a/b:c d')).toBe('a-b-c-d')
    expect(safeSessionId('中文')).toBe('--')
  })

  it('handles UUID format safely', () => {
    const uuid = '550e8400-e29b-41d4-a716-446655440000'
    expect(safeSessionId(uuid)).toBe(uuid)
  })

  it('preserves alphanumeric, hyphens, and underscores', () => {
    expect(safeSessionId('session_abc-123')).toBe('session_abc-123')
  })
})

describe('detectDelegatedRoot', () => {
  it('returns parent when basename is daemon (DelegateSubgroup)', () => {
    const result = detectDelegatedRoot('/system.slice/beecodeai-daemon-v6.service/daemon')
    expect(result).toBe('/sys/fs/cgroup/system.slice/beecodeai-daemon-v6.service')
  })

  it('returns self when basename is not daemon', () => {
    const result = detectDelegatedRoot('/system.slice/beecodeai-daemon-v6.service')
    expect(result).toBe('/sys/fs/cgroup/system.slice/beecodeai-daemon-v6.service')
  })

  it('handles nested service paths', () => {
    const result = detectDelegatedRoot('/user.slice/user-1000.slice/user@1000.service/daemon')
    expect(result).toBe('/sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service')
  })
})

describe('enableSubtreeControl', () => {
  it('generates correct +controller format from available controllers', () => {
    const available = 'cpuset cpu io memory hugetlb pids rdma misc dmem'
    const result = enableSubtreeControl(available)
    expect(result).toBe('+cpu +io +memory +pids')
  })

  it('skips unavailable controllers', () => {
    const available = 'cpu memory pids'
    const result = enableSubtreeControl(available)
    expect(result).toBe('+cpu +memory +pids')
  })

  it('returns empty string when none available', () => {
    const available = 'cpuset hugetlb rdma'
    const result = enableSubtreeControl(available)
    expect(result).toBe('')
  })
})

describe('parseCpuStat', () => {
  it('parses usage_usec, throttled_usec, nr_throttled', () => {
    const content =
      'usage_usec 123456\nuser_usec 100000\nsystem_usec 23456\nnr_throttled 5\nthrottled_usec 10000'
    const result = parseCpuStat(content)
    expect(result.usageUsec).toBe(123456)
    expect(result.throttledUsec).toBe(10000)
    expect(result.nrThrottled).toBe(5)
  })

  it('handles missing optional fields gracefully', () => {
    const content = 'usage_usec 100\nuser_usec 50\nsystem_usec 50'
    const result = parseCpuStat(content)
    expect(result.usageUsec).toBe(100)
    expect(result.throttledUsec).toBe(0)
    expect(result.nrThrottled).toBe(0)
  })

  it('handles throttled_usec with nr_throttled value 0', () => {
    const content = 'usage_usec 0\nnr_throttled 0\nthrottled_usec 0'
    const result = parseCpuStat(content)
    expect(result.nrThrottled).toBe(0)
    expect(result.throttledUsec).toBe(0)
  })
})

describe('parseMemoryCurrent', () => {
  it('parses memory.current value', () => {
    expect(parseMemoryCurrent('1048576')).toBe(1048576)
    expect(parseMemoryCurrent('0\n')).toBe(0)
  })
})

describe('parsePidsCurrent', () => {
  it('parses pids.current value', () => {
    expect(parsePidsCurrent('42')).toBe(42)
    expect(parsePidsCurrent('0\n')).toBe(0)
  })
})

describe('parseIoStat', () => {
  it('parses single device io.stat line', () => {
    const content = '8:0 rbytes=1000 wbytes=2000 rios=10 wios=20 dbytes=0 dios=0'
    const result = parseIoStat(content)
    expect(result).toHaveLength(1)
    expect(result[0]).toEqual({
      device: '8:0',
      rbytes: 1000,
      wbytes: 2000,
      rios: 10,
      wios: 20,
    })
  })

  it('parses multiple device lines', () => {
    const content =
      '8:0 rbytes=100 wbytes=200 rios=1 wios=2 dbytes=0 dios=0\n8:16 rbytes=300 wbytes=400 rios=3 wios=4 dbytes=0 dios=0'
    const result = parseIoStat(content)
    expect(result).toHaveLength(2)
    expect(result[0].device).toBe('8:0')
    expect(result[1].device).toBe('8:16')
  })

  it('handles empty content', () => {
    expect(parseIoStat('')).toEqual([])
  })

  it('skips lines with no device prefix', () => {
    expect(parseIoStat('garbage')).toEqual([])
  })
})
