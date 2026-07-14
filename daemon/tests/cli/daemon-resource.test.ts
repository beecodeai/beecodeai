/**
 * CLI daemon resource 命令测试
 *
 * 验证 daemon resource 子命令的注册、参数映射和列定义一致性。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const { mockApiCall } = vi.hoisted(() => ({
  mockApiCall: vi.fn().mockResolvedValue({
    isolation: 'cgroup',
    fallback_reason: null,
    guard: {
      psi: { memory: 'ok', io: 'ok' },
      limits: { cpu_cores: 80, memory_high_bytes: 30064771072, memory_max_bytes: 34359738368 },
    },
    active_session_count: 0,
    sessions: [],
    heavy_workloads: [],
  }),
}))

vi.mock('../../src/cli/shared.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/cli/shared.js')>()
  return {
    ...actual,
    apiCall: mockApiCall,
  }
})

import { Command } from 'commander'
import { registerDaemonCommands } from '../../src/cli/commands/daemon.js'
import {
  HEAVY_WORKLOAD_COLUMNS,
  SESSION_RESOURCE_COLUMNS,
} from '../../src/cli/commands/daemon-resource.js'
import { apiCall } from '../../src/cli/shared.js'

describe('daemon resource 命令注册', () => {
  let program: Command

  beforeEach(() => {
    program = new Command()
    program.option('--json', 'JSON 输出')
    registerDaemonCommands(program)
    vi.mocked(apiCall).mockReset()
    vi.mocked(apiCall).mockResolvedValue({
      isolation: 'cgroup',
      fallback_reason: null,
      guard: {
        psi: { memory: 'ok', io: 'ok' },
        limits: { cpu_cores: 80, memory_high_bytes: 30064771072, memory_max_bytes: 34359738368 },
      },
      active_session_count: 0,
      sessions: [],
      heavy_workloads: [],
    })
  })

  it('注册 daemon resource 子命令', () => {
    const daemonCmd = program.commands.find((c) => c.name() === 'daemon')!
    expect(daemonCmd).toBeDefined()

    const resourceCmd = daemonCmd.commands.find((c) => c.name() === 'resource')
    expect(resourceCmd).toBeDefined()
    expect(resourceCmd?.description()).toContain('资源')
  })

  it('daemon resource 调用 apiCall daemon/resource 无参', async () => {
    const daemonCmd = program.commands.find((c) => c.name() === 'daemon')!
    const resourceCmd = daemonCmd.commands.find((c) => c.name() === 'resource')!
    await resourceCmd?.parseAsync(['node', 'test'])

    expect(mockApiCall).toHaveBeenCalledWith('daemon/resource', {})
  })
})

describe('SESSION_RESOURCE_COLUMNS 列定义', () => {
  it('包含所有展示字段', () => {
    const keys = SESSION_RESOURCE_COLUMNS.map((c) => c.key)
    expect(keys).toEqual(['session_id', 'agent', 'task', 'cpu', 'memory', 'io', 'pids', 'breaker'])
  })

  it('每个列都有 header', () => {
    for (const col of SESSION_RESOURCE_COLUMNS) {
      expect(col.header.length).toBeGreaterThan(0)
    }
  })
})

describe('HEAVY_WORKLOAD_COLUMNS 列定义', () => {
  it('包含所有展示字段', () => {
    const keys = HEAVY_WORKLOAD_COLUMNS.map((c) => c.key)
    expect(keys).toEqual(['name', 'alive', 'memory', 'cpu', 'io', 'pids'])
  })

  it('每个列都有 header', () => {
    for (const col of HEAVY_WORKLOAD_COLUMNS) {
      expect(col.header.length).toBeGreaterThan(0)
    }
  })
})
