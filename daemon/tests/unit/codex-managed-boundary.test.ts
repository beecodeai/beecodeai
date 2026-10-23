import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

describe('Codex managed Worker production boundary', () => {
  it('registers managed metadata without importing the daemon-local Codex runtime', () => {
    const server = readFileSync(
      new URL('../../src/runtime/daemon-runtime-host.ts', import.meta.url),
      'utf8',
    )
    const registration = readFileSync(
      new URL('../../src/runtime/managed-runtime-registration.ts', import.meta.url),
      'utf8',
    )

    expect(server).not.toContain("from './runtime/codex/CodexRuntime'")
    expect(server).not.toContain('new CodexRuntime()')
    expect(server).toContain('registerManagedRuntimeMetadata(getRuntimeManager())')
    expect(registration).toContain('codex: getCodexVersion')
  })

  it('loads the Codex client only behind the dynamically imported Worker adapter', () => {
    const definitions = readFileSync(
      new URL('../../src/runtime/worker/runtime-worker-definition.ts', import.meta.url),
      'utf8',
    )
    const daemonSources = [
      readFileSync(new URL('../../src/runtime/daemon-runtime-host.ts', import.meta.url), 'utf8'),
      readFileSync(
        new URL('../../src/services/runtime-session-factory.ts', import.meta.url),
        'utf8',
      ),
    ].join('\n')

    expect(definitions).toContain("await import('../codex/worker-adapter')")
    expect(daemonSources).not.toContain("from 'codex-app-server-client'")
    expect(daemonSources).not.toContain("from './runtime/codex/CodexRuntime'")
  })

  it('never migrates an already-spawned process into a cgroup by pid', () => {
    const adapter = readFileSync(
      new URL('../../src/runtime/codex/worker-adapter.ts', import.meta.url),
      'utf8',
    )

    // 契约是「已 spawn 的进程不做 post-spawn cgroup 迁移」，不是「不得读取 pid」。
    // client.process.pid 只用于中断时回收 app-server（codex.js wrapper 的直接子
    // 进程）的工具后代；cgroup 归属仍由 Worker 根继承。
    expect(adapter).not.toContain('attachPid')
    expect(adapter).not.toContain('cgroup.procs')
  })
})
