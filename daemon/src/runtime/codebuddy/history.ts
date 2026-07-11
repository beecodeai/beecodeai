/**
 * CodeBuddy 历史查询 — 通过 V1 query({ options: { resume } }) 读取历史消息
 *
 * query.js 契约：当 prompt 省略且 options.resume 提供时，CLI 回放该 session
 * 的历史消息而不触发新的 agent 响应（等价于旧 V2 的 resumeSession().stream()）。
 * 转换后统一为 SDKMessage 格式。
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { Options } from '@tencent-ai/agent-sdk'
import { query as sdkQuery } from '@tencent-ai/agent-sdk'
import { convertCodeBuddyMessage } from './converter'
import { resolveCodeBuddyEnv } from './shared'

/** resume 历史查询所需的最小上下文 */
export interface CodeBuddyHistoryOptions {
  /** CodeBuddy session ID（= daemon session 的 runtime_session_id） */
  sessionId: string
  /** 工作目录 */
  workdir: string
  /** Provider 环境变量（必须包含 CODEBUDDY_API_KEY，可选 CODEBUDDY_BASE_URL） */
  providerEnv: Record<string, string>
}

/**
 * 获取 CodeBuddy session 的历史消息。
 *
 * 必须传入完整的 provider env（API key / base URL / model），
 * 否则切换 provider 后 resume 会失败或读到错误的模型配置。
 */
export async function getCodeBuddyHistory(opts: CodeBuddyHistoryOptions): Promise<SDKMessage[]> {
  const { apiKey, baseUrl, cleanModel } = resolveCodeBuddyEnv(opts.providerEnv)
  const isBuiltin = !apiKey && !baseUrl

  const options: Options = {
    cwd: opts.workdir,
    model: cleanModel || undefined,
    env: {},
    permissionMode: 'bypassPermissions',
    settingSources: ['user', 'project', 'local'],
    // 自配模式：注入 provider env；内置模式：不传 extraArgs
    ...(isBuiltin
      ? {}
      : {
          extraArgs: {
            settings: JSON.stringify({
              env: {
                CODEBUDDY_API_KEY: apiKey,
                CODEBUDDY_BASE_URL: baseUrl,
              },
            }),
          },
        }),
    includePartialMessages: false,
    // prompt 省略 + resume → CLI 回放历史，不触发新 agent 响应
    resume: opts.sessionId,
  }

  const q = sdkQuery({ options })

  const messages: SDKMessage[] = []
  try {
    // 迭代自动 connect + initialize；首个 result 处 SDK 终止迭代
    for await (const msg of q) {
      const sdkMsg = convertCodeBuddyMessage(msg)
      if (sdkMsg) {
        messages.push(sdkMsg)
      }
    }
  } finally {
    try {
      await q.return()
    } catch {
      // best-effort
    }
  }

  return messages
}
