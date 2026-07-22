/**
 * MimoRuntime — IRuntime 的 MiMo Code 实现
 *
 * 薄壳：核心逻辑委托给 shared.ts，与 OpenCodeRuntime 共享同一个 helper。
 * serveCommand='mimo' 确保 opencode-server.ts 用 mimo serve 启动 server。
 *
 * 用户视角：独立 Runtime（runtime_type='mimocode'），与 OpenCode 无关。
 * 代码视角：通过组合复用 OpenCode 协议族共享逻辑。
 */

import type { RuntimeCapabilities } from '../../resources/interface'
import {
  DEFAULT_RUNTIME_CAPABILITIES,
  type IRuntime,
  type IRuntimeSession,
  type RuntimeSessionOptions,
} from '../interface'
import { canResumeOpencodeSession, createOpencodeCompatibleSession } from '../opencode/shared'

const MIMO_CAPABILITIES: RuntimeCapabilities = {
  ...DEFAULT_RUNTIME_CAPABILITIES,
  processIsolation: 'attach-pid',
  hardKill: true,
  resourceStats: true,
}

export class MimoRuntime implements IRuntime {
  readonly id = 'mimocode'
  readonly name = 'MiMo Code'
  readonly capabilities = MIMO_CAPABILITIES

  async canResume(runtimeSessionId: string, _workdir: string): Promise<boolean> {
    return canResumeOpencodeSession(runtimeSessionId)
  }

  async getVersion(): Promise<string | undefined> {
    try {
      const { exec } = await import('node:child_process')
      const { promisify } = await import('node:util')
      const execAsync = promisify(exec)
      const { stdout } = await execAsync('mimo --version')
      return stdout.trim() || undefined
    } catch {
      return undefined
    }
  }

  async createSession(options: RuntimeSessionOptions): Promise<IRuntimeSession> {
    return createOpencodeCompatibleSession('mimo', options)
  }
}
