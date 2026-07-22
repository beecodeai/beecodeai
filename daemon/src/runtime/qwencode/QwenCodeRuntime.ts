/**
 * QwenCodeRuntime — IRuntime 的 Qwen Code 实现
 *
 * 通过 @qwen-code/sdk 的 query() spawn CLI 子进程，实现拉模型 session。
 * 与 ClaudeRuntime 同构：SDK 内部 ProcessTransport spawn CLI → 消息直通。
 *
 * 不做：resume、hooks、history、QWEN_HOME（本版最小化接入）。
 */

import { createRequire } from 'node:module'
import type { SDKUserMessage as QwenSDKUserMessage } from '@qwen-code/sdk'
import { query } from '@qwen-code/sdk'
import { resolveProviderModelInfo } from '../../services/model-utils'
import { buildBeecodeaiContextEnv } from '../../services/session-path'
import { buildSystemPrompt } from '../../services/system-prompt'
import {
  DEFAULT_RUNTIME_CAPABILITIES,
  type IRuntime,
  type IRuntimeSession,
  type RuntimeSessionOptions,
} from '../interface'
import { InputInbox } from '../shared/input-inbox'
import { QwenCodeRuntimeSession } from './QwenCodeRuntimeSession'

function assertCompleteProtocolConfig(env: Record<string, string>): void {
  const protocols = [
    ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_MODEL'],
    ['OPENAI_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_MODEL'],
  ] as const
  for (const keys of protocols) {
    const values = keys.map((key) => env[key])
    if (!values.some(Boolean)) continue
    const missingKey = keys.find((key) => !env[key]?.trim())
    if (missingKey) throw new Error(`${missingKey} is required for configured provider`)
  }
}

export class QwenCodeRuntime implements IRuntime {
  readonly id = 'qwencode'
  readonly name = 'Qwen Code'
  readonly capabilities = DEFAULT_RUNTIME_CAPABILITIES

  async getVersion(): Promise<string | undefined> {
    try {
      const sdkRequire = createRequire(import.meta.url)
      const pkgPath = sdkRequire.resolve('@qwen-code/sdk/package.json')
      const cliPath = `${pkgPath.replace(/\/package\.json$/, '')}/dist/cli/cli.js`
      const { exec } = await import('node:child_process')
      const { promisify } = await import('node:util')
      const execAsync = promisify(exec)
      const { stdout } = await execAsync(`${process.execPath} "${cliPath}" --version`)
      return stdout.trim() || undefined
    } catch {
      return undefined
    }
  }

  async createSession(options: RuntimeSessionOptions): Promise<IRuntimeSession> {
    assertCompleteProtocolConfig(options.providerEnv)
    // 1. 复用共享函数解析 provider（与 OpenCode/Codex 一致）
    const info = resolveProviderModelInfo(options.providerEnv)
    const authType = info?.format === 'anthropic' ? 'anthropic' : 'openai'
    const model = info?.modelID

    // 2. 构建系统提示词（与 Claude/OpenCode 同构）
    const systemPrompt = options.agentContext
      ? {
          type: 'preset' as const,
          preset: 'qwen_code' as const,
          append: buildSystemPrompt(options.agentContext),
        }
      : undefined

    // 3. stderr 日志钩子（对齐 Claude/Codex）
    const stderr = (msg: string) => {
      const lines = msg.replace(/\n$/, '').split('\n')
      for (const line of lines) {
        if (line) console.error(`[qwencode:stderr session=${options.sessionId}] ${line}`)
      }
    }

    // 3.5. env key 兼容：Qwen CLI 的 AUTH_ENV_MAPPINGS 只认 ANTHROPIC_API_KEY，
    // 但 provider 可能只配置了 ANTHROPIC_AUTH_TOKEN（与 Claude/Codex 共用）。
    // 在传 env 前补齐缺失的 key，避免 CLI 因找不到 ANTHROPIC_API_KEY 启动失败。
    //
    // 注入 beecodeai 上下文 env（agent/task 身份信息），
    // 防止 CLI 继承 daemon 进程的外层身份变量导致身份串扰。
    const env = {
      ...options.providerEnv,
      ...buildBeecodeaiContextEnv({ agentId: options.agentId, taskId: options.taskId }),
    }
    if (authType === 'anthropic' && env.ANTHROPIC_AUTH_TOKEN && !env.ANTHROPIC_API_KEY) {
      env.ANTHROPIC_API_KEY = env.ANTHROPIC_AUTH_TOKEN
    }

    // 4. 创建 push→pull 桥接 inbox + spawn CLI
    const inbox = new InputInbox<QwenSDKUserMessage>()
    const q = query({
      prompt: inbox,
      options: {
        cwd: options.workdir,
        model,
        authType,
        env,
        systemPrompt,
        permissionMode: 'yolo',
        includePartialMessages: false,
        sessionId: options.runtimeSessionId ?? options.sessionId,
        stderr,
        // 禁用交互式工具：daemon 无人值守场景下，ask_user_question 和
        // exit_plan_mode 会让模型绕过 beecodeai comment create 与 Boss 通信，
        // 导致 Boss 看不到 Agent 的回复。
        excludeTools: ['ask_user_question', 'exit_plan_mode'],
      },
    })

    return new QwenCodeRuntimeSession({
      sessionId: options.sessionId,
      query: q,
      inbox,
    })
  }
}
