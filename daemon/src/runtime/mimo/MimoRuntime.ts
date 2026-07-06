/**
 * MimoRuntime — IRuntime 的 MiMo Code 实现
 *
 * 薄壳：核心逻辑委托给 shared.ts，与 OpenCodeRuntime 共享同一个 helper。
 * serveCommand='mimo' 确保 opencode-server.ts 用 mimo serve 启动 server。
 *
 * 用户视角：独立 Runtime（runtime_type='mimocode'），与 OpenCode 无关。
 * 代码视角：通过组合复用 OpenCode 协议族共享逻辑。
 */

import type { IRuntime, IRuntimeSession, RuntimeSessionOptions } from '../interface'
import { canResumeOpencodeSession, createOpencodeCompatibleSession } from '../opencode/shared'

export class MimoRuntime implements IRuntime {
  readonly id = 'mimocode'
  readonly name = 'MiMo Code'

  async canResume(daemonSessionId: string, _workdir: string): Promise<boolean> {
    return canResumeOpencodeSession('mimo', daemonSessionId)
  }

  async createSession(options: RuntimeSessionOptions): Promise<IRuntimeSession> {
    return createOpencodeCompatibleSession('mimo', options)
  }
}
