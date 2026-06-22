/**
 * sdk-e2e-test.ts 的辅助函数（拆分以保持主文件 ≤400 行）。
 */

import type { StreamEvent } from '../../src/lib/schemas/index.js'
import type { createClient } from '../../src/lib/sdk/client.js'

export function log(tag: string, ...args: unknown[]) {
  console.log(`[${tag}]`, ...args)
}

/**
 * v4.2 turn 边界判定：SDKMessage 中 `data.type === 'result'`。
 * receiveEvents 是 session-scoped（result 不退出生成器），调用方据此手动 break。
 */
export function isTurnEnd(event: StreamEvent): boolean {
  return event.type === 'SDKMessage' && (event.data as { type?: string }).type === 'result'
}

/** result 的 subtype（用于判断本轮成败）。 */
export function turnEndSubtype(event: StreamEvent): string | undefined {
  return (event.data as { subtype?: string }).subtype
}

/**
 * 解析真实 transcript sessionId。
 *
 * v4.2：query/open 返回的 sessionId 是 daemon 自生成的随机 UUID，与 SDK 写盘的
 * transcript id 解耦。持久化校验不能用 query/open id 去 getMessages —— 必须经
 * session/list 按唯一 marker 解析真实 transcript id。transcript 渐进写盘，轮询直至出现。
 */
export async function resolveTranscriptId(
  client: ReturnType<typeof createClient>,
  workDir: string,
  marker: string,
  timeoutMs = 20_000,
): Promise<string> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const list = await client.session.list({ dir: workDir })
    const match = list.find((s) => s.firstPrompt?.includes(marker) || s.summary?.includes(marker))
    if (match) return match.sessionId
    await new Promise((r) => setTimeout(r, 500))
  }
  return ''
}

/**
 * 归纳 message.content 的块类型字符串。content 可能是 string（SDK 持久化的
 * 首条 user 消息常为纯字符串）或 block[]，两种形态都要安全处理。
 */
export function contentTypes(content: unknown): string {
  if (typeof content === 'string') return 'text(string)'
  if (Array.isArray(content)) return content.map((c) => (c as { type?: string }).type).join(',')
  return '(none)'
}

export function logEvent(seq: number | undefined, event: StreamEvent) {
  if (event.type === 'SDKMessage') {
    const msg = event.data as Record<string, unknown>
    const type = msg.type as string
    if (type === 'stream_event') {
      const evt = msg.event as Record<string, unknown>
      const evtType = evt?.type as string
      if (evtType === 'content_block_start') {
        const cb = evt.content_block as Record<string, unknown>
        log(`  seq=${seq}`, `stream_event: content_block_start type=${cb?.type} id=${cb?.id}`)
      } else if (evtType === 'content_block_stop') {
        log(`  seq=${seq}`, 'stream_event: content_block_stop')
      }
      // content_block_delta：略过冗余增量
    } else if (type === 'result' || type === 'system') {
      log(`  seq=${seq}`, `SDKMessage: ${type} subtype=${msg.subtype}`)
    } else {
      log(`  seq=${seq}`, `SDKMessage: type=${type}`)
    }
  } else if (event.type === 'SDKCallback') {
    const data = event.data as Record<string, unknown>
    log(`  seq=${seq}`, `SDKCallback: type=${data.callbackType} id=${data.callbackId}`)
  } else if (event.type === 'SessionTerminated') {
    const data = event.data as { reason?: string; error?: { code?: string } }
    log(
      `  seq=${seq}`,
      `SessionTerminated: reason=${data.reason} error=${data.error?.code ?? '(none)'}`,
    )
  }
}

export function buildTestOptions(workDir: string, providerEnv: Record<string, string>) {
  return {
    cwd: workDir,
    includePartialMessages: true,
    settingSources: ['user', 'project', 'local'],
    env: providerEnv,
    model: providerEnv.ANTHROPIC_MODEL,
    permissionMode: 'bypassPermissions',
    allowDangerouslySkipPermissions: true,
  }
}
