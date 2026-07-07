/**
 * CodeBuddy 历史查询 — 通过 resumeSession.stream() 读取历史消息
 *
 * resumeSession() → stream() without send() = 返回历史消息
 * 转换后统一为 SDKMessage 格式
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { SessionOptions } from '@tencent-ai/agent-sdk'
import { convertCodeBuddyMessage } from './converter'
import { resolveCodeBuddyEnv } from './shared'

/** resumeSession 所需的最小上下文 */
export interface CodeBuddyHistoryOptions {
  /** CodeBuddy session ID（= daemon session ID） */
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
  const { unstable_v2_resumeSession } = await import('@tencent-ai/agent-sdk')

  const { apiKey, baseUrl, cleanModel } = resolveCodeBuddyEnv(opts.providerEnv)
  const isBuiltin = !apiKey && !baseUrl

  const sessionOptions: SessionOptions = {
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
  }

  const session = unstable_v2_resumeSession(opts.sessionId, sessionOptions)

  const messages: SDKMessage[] = []

  try {
    // resume session → stream() without send() = 历史消息回放
    for await (const msg of session.stream()) {
      const sdkMsg = convertCodeBuddyMessage(msg)
      if (sdkMsg) {
        messages.push(sdkMsg)
      }
    }
  } finally {
    try {
      session.close()
    } catch {
      // best-effort
    }
  }

  return messages
}
