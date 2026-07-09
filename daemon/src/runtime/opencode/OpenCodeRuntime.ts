/**
 * OpenCodeRuntime — IRuntime 的 OpenCode 实现
 *
 * daemon 级单例，通过全局 opencode server（lazy 启动）工作。
 * session 创建时通过 client({ directory }) 指定工作目录。
 *
 * 本文件为薄壳 — 核心逻辑在 shared.ts，供 OpenCode / MiMo / Kilo 共用。
 */

import type { RuntimeCapabilities } from '../../resources/interface'
import {
  DEFAULT_RUNTIME_CAPABILITIES,
  type IRuntime,
  type IRuntimeSession,
  type RuntimeSessionOptions,
} from '../interface'
import { canResumeOpencodeSession, createOpencodeCompatibleSession } from './shared'

const OPENCODE_CAPABILITIES: RuntimeCapabilities = {
  ...DEFAULT_RUNTIME_CAPABILITIES,
  processIsolation: 'attach-pid',
  hardKill: true,
  resourceStats: true,
}

export class OpenCodeRuntime implements IRuntime {
  readonly id = 'opencode'
  readonly name = 'OpenCode'
  readonly capabilities = OPENCODE_CAPABILITIES

  async canResume(daemonSessionId: string, _workdir: string): Promise<boolean> {
    return canResumeOpencodeSession('opencode', daemonSessionId)
  }

  async createSession(options: RuntimeSessionOptions): Promise<IRuntimeSession> {
    return createOpencodeCompatibleSession('opencode', options)
  }
}
