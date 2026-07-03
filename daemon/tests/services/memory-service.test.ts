/**
 * memory-service 单元测试
 *
 * 只测纯逻辑层（cwd 匹配、parent 传播、workdir 聚合、cmdline 分类），
 * 不测 /proc 系统调用（系统调用层在集成测试验证）。
 */

import { describe, expect, it } from 'vitest'
import {
  buildMemoryReport,
  classifyProcess,
  matchSessionWorkdir,
  type ProcessInfo,
  type SessionInfo,
} from '../../src/services/memory-service'

// ============================================================================
// helpers
// ============================================================================

function makeProc(overrides: Partial<ProcessInfo> & { pid: number; ppid: number }): ProcessInfo {
  return {
    rss: 100 * 1024 * 1024, // 100 MB
    cwd: '/tmp',
    cmdline: 'node test',
    ...overrides,
  }
}

function makeSession(overrides: Partial<SessionInfo>): SessionInfo {
  return {
    sessionId: 'session-1',
    agentId: 'agent-1',
    taskId: 'task-1',
    workdir: '/home/ubuntu/.beecodeai-v4/workdirs/agent-1/task-1',
    runtimeType: 'claude',
    ...overrides,
  }
}

// ============================================================================
// matchSessionWorkdir
// ============================================================================

describe('matchSessionWorkdir', () => {
  it('exact match', () => {
    const sessions = [makeSession({ workdir: '/tmp/project' })]
    const result = matchSessionWorkdir('/tmp/project', sessions)
    expect(result).toBe(sessions[0])
  })

  it('prefix match (subdirectory)', () => {
    const sessions = [makeSession({ workdir: '/tmp/project' })]
    const result = matchSessionWorkdir('/tmp/project/sub/dir', sessions)
    expect(result).toBe(sessions[0])
  })

  it('prefix match must be directory boundary', () => {
    const sessions = [
      makeSession({ workdir: '/tmp/project' }),
      makeSession({ sessionId: 'session-2', workdir: '/tmp/project-2' }),
    ]
    // /tmp/project-2 should NOT match /tmp/project (no boundary after "project")
    const result = matchSessionWorkdir('/tmp/project-2', sessions)
    expect(result).toBe(sessions[1])
  })

  it('no match returns undefined', () => {
    const sessions = [makeSession({ workdir: '/tmp/project' })]
    const result = matchSessionWorkdir('/other/path', sessions)
    expect(result).toBeUndefined()
  })

  it('empty workdir skipped', () => {
    const sessions = [makeSession({ workdir: '' })]
    const result = matchSessionWorkdir('/tmp/project', sessions)
    expect(result).toBeUndefined()
  })

  it('longer prefix wins (deeper match)', () => {
    const sessions = [
      makeSession({ workdir: '/tmp/project' }),
      makeSession({ sessionId: 's2', workdir: '/tmp/project/sub' }),
    ]
    // /tmp/project/sub/extra should match the deeper session first
    const result = matchSessionWorkdir('/tmp/project/sub/extra', sessions)
    expect(result).toBe(sessions[1])
  })
})

// ============================================================================
// classifyProcess
// ============================================================================

describe('classifyProcess', () => {
  it('identifies Claude process', () => {
    const p = makeProc({ pid: 1, ppid: 0, cmdline: '/usr/bin/claude --session-id xxx' })
    expect(classifyProcess(p).runtime).toBe('claude')
  })

  it('identifies Codex process', () => {
    const p = makeProc({ pid: 1, ppid: 0, cmdline: 'node codex app-server' })
    expect(classifyProcess(p).runtime).toBe('codex')
  })

  it('identifies OpenCode session process', () => {
    const p = makeProc({ pid: 1, ppid: 0, cmdline: 'opencode serve --port 1234' })
    expect(classifyProcess(p).runtime).toBe('opencode')
    expect(classifyProcess(p).isServer).toBe(true)
  })

  it('generic node process is not a server', () => {
    const p = makeProc({ pid: 1, ppid: 0, cmdline: 'node something.js' })
    expect(classifyProcess(p).runtime).toBeUndefined()
    expect(classifyProcess(p).isServer).toBe(false)
  })
})

// ============================================================================
// buildMemoryReport
// ============================================================================

describe('buildMemoryReport', () => {
  it('aggregates sessions by workdir', () => {
    const sessions: SessionInfo[] = [
      {
        sessionId: 's1',
        agentId: 'a1',
        taskId: 't1',
        workdir: '/home/beecodeai/workdirs/a1/t1',
        runtimeType: 'claude',
      },
    ]
    const processes: ProcessInfo[] = [
      {
        pid: 100,
        ppid: 1,
        rss: 200 * 1024 * 1024,
        cwd: '/home/beecodeai/workdirs/a1/t1',
        cmdline: 'claude --session-id x',
      },
      {
        pid: 101,
        ppid: 100,
        rss: 50 * 1024 * 1024,
        cwd: '/home/beecodeai/workdirs/a1/t1/sub',
        cmdline: 'bash test',
      },
    ]

    const report = buildMemoryReport(sessions, processes)

    expect(report.workdirs).toHaveLength(1)
    expect(report.workdirs[0].session_ids).toContain('s1')
    expect(report.workdirs[0].rss_bytes).toBe(250 * 1024 * 1024)
    expect(report.workdirs[0].process_count).toBe(2)
  })

  it('propagates parent attribution to unlinked children', () => {
    // Parent 100 matched to session s1. Child 101 cwd is /other → no direct match.
    // Should inherit s1 via ppid propagation.
    const sessions: SessionInfo[] = [makeSession({ workdir: '/home/beecodeai/workdirs/a1/t1' })]
    const processes: ProcessInfo[] = [
      { pid: 100, ppid: 1, rss: 100, cwd: '/home/beecodeai/workdirs/a1/t1', cmdline: 'claude' },
      { pid: 101, ppid: 100, rss: 200, cwd: '/other', cmdline: 'node npm' },
    ]

    const report = buildMemoryReport(sessions, processes)
    expect(report.workdirs[0].rss_bytes).toBe(300)
    expect(report.workdirs[0].process_count).toBe(2)
  })

  it('grandchild inherits via ppid chain', () => {
    const sessions: SessionInfo[] = [makeSession({ workdir: '/home/beecodeai/workdirs/a1/t1' })]
    const processes: ProcessInfo[] = [
      { pid: 100, ppid: 1, rss: 100, cwd: '/home/beecodeai/workdirs/a1/t1', cmdline: 'claude' },
      { pid: 101, ppid: 100, rss: 200, cwd: '/other1', cmdline: 'bash' },
      { pid: 102, ppid: 101, rss: 300, cwd: '/other2', cmdline: 'npm test' },
    ]

    const report = buildMemoryReport(sessions, processes)
    expect(report.workdirs[0].rss_bytes).toBe(600)
    expect(report.workdirs[0].process_count).toBe(3)
  })

  it('shared server (opencode) is NOT attributed to sessions', () => {
    const sessions: SessionInfo[] = [
      makeSession({ workdir: '/home/beecodeai/workdirs/a1/t1', runtimeType: 'opencode' }),
    ]
    const processes: ProcessInfo[] = [
      // opencode server for daemon (cwd = daemon dir, not session workdir)
      { pid: 100, ppid: 1, rss: 500, cwd: '/home/dev/daemon', cmdline: 'opencode serve --port 0' },
      // opencode session process (cwd = session workdir)
      {
        pid: 101,
        ppid: 1,
        rss: 300,
        cwd: '/home/beecodeai/workdirs/a1/t1',
        cmdline: 'opencode serve --port x',
      },
    ]

    const report = buildMemoryReport(sessions, processes)
    expect(report.workdirs).toHaveLength(1)
    expect(report.workdirs[0].rss_bytes).toBe(300) // only session process
    expect(report.unattributed.rss_bytes).toBe(500) // daemon server
  })

  it('unattributed processes are tracked', () => {
    const sessions: SessionInfo[] = [makeSession({ workdir: '/home/beecodeai/workdirs/a1/t1' })]
    const processes: ProcessInfo[] = [
      { pid: 100, ppid: 1, rss: 100, cwd: '/home/beecodeai/workdirs/a1/t1', cmdline: 'claude' },
      { pid: 200, ppid: 1, rss: 50, cwd: '/unmatched/path', cmdline: 'random-process' },
    ]

    const report = buildMemoryReport(sessions, processes)
    expect(report.workdirs[0].rss_bytes).toBe(100)
    expect(report.unattributed.rss_bytes).toBe(50)
    expect(report.unattributed.process_count).toBe(1)
  })

  it('multiple sessions sharing workdir aggregate correctly', () => {
    const sessions: SessionInfo[] = [
      makeSession({ sessionId: 's1', workdir: '/shared' }),
      makeSession({ sessionId: 's2', workdir: '/shared' }),
    ]
    const processes: ProcessInfo[] = [
      { pid: 100, ppid: 1, rss: 100, cwd: '/shared', cmdline: 'claude' },
    ]

    const report = buildMemoryReport(sessions, processes)
    expect(report.workdirs).toHaveLength(1)
    expect(report.workdirs[0].session_ids).toEqual(['s1', 's2'])
    expect(report.workdirs[0].rss_bytes).toBe(100)
  })

  it('empty input produces empty report', () => {
    const report = buildMemoryReport([], [])
    expect(report.workdirs).toEqual([])
    expect(report.unattributed.rss_bytes).toBe(0)
  })

  it('sorts sessions by rss descending', () => {
    const sessions: SessionInfo[] = [
      makeSession({ sessionId: 's1', workdir: '/w1' }),
      makeSession({ sessionId: 's2', workdir: '/w2' }),
    ]
    const processes: ProcessInfo[] = [
      { pid: 100, ppid: 1, rss: 100, cwd: '/w1', cmdline: 'claude' },
      { pid: 200, ppid: 1, rss: 300, cwd: '/w2', cmdline: 'claude' },
    ]

    const report = buildMemoryReport(sessions, processes)
    expect(report.workdirs[0].rss_bytes).toBe(300) // w2 first (higher RSS)
    expect(report.workdirs[1].rss_bytes).toBe(100)
  })
})
