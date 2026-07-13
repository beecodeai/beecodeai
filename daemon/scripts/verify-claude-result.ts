/**
 * verify-claude-result.ts — 实测 Claude Agent SDK result message 格式
 *
 * 目的：验证 P3-2「errors 数组区分中断 vs API 错误」的安全性假设。
 * 直接调用 claude-agent-sdk 的 query()，打印各场景下 result message 的关键字段：
 *   subtype / is_error / errors / terminal_reason / api_error_status
 *
 * 场景：
 *   normal    — 正常完成
 *   interrupt — 用户中断（query.interrupt()）
 *   badkey    — 无效 token（401）
 *   badmodel  — 不存在的模型（404/model_error）
 *
 * 用法：
 *   npx tsx scripts/verify-claude-result.ts normal
 *   npx tsx scripts/verify-claude-result.ts interrupt
 *   npx tsx scripts/verify-claude-result.ts badkey
 *   npx tsx scripts/verify-claude-result.ts badmodel
 */
import { query } from '@anthropic-ai/claude-agent-sdk'
import { loadAcceptanceEnv } from './shared/env'

const scenario = process.argv[2] ?? 'normal'

function buildOptions() {
  const { anthropic } = loadAcceptanceEnv()
  const env: Record<string, string | undefined> = { ...anthropic.env }
  let model = anthropic.env.ANTHROPIC_MODEL || 'deepseek-v4-pro'
  if (scenario === 'badkey') {
    env.ANTHROPIC_AUTH_TOKEN = 'sk-invalid-token-for-testing'
  } else if (scenario === 'badmodel') {
    model = 'nonexistent-model-xxx-404'
  }
  return { model, env, permissionMode: 'bypassPermissions' as const }
}

async function run() {
  const promptText =
    scenario === 'interrupt' ? '请写一首 300 字关于秋天的诗，慢慢写' : '只回复两个字：你好'
  const q = query({ prompt: promptText, options: buildOptions() })

  if (scenario === 'interrupt') {
    // 给模型一点启动时间再中断
    setTimeout(() => {
      console.log('[trigger] query.interrupt()')
      q.interrupt().catch((e) => console.log('[interrupt error]', e))
    }, 1200)
  }

  let msgCount = 0
  for await (const msg of q as AsyncIterable<{ type: string } & Record<string, unknown>>) {
    msgCount++
    if (msg.type === 'result') {
      console.log(`\n=== RESULT (scenario=${scenario}, msgs=${msgCount}) ===`)
      console.log(
        JSON.stringify(
          {
            subtype: msg.subtype,
            is_error: msg.is_error,
            errors: msg.errors,
            terminal_reason: msg.terminal_reason,
            api_error_status: msg.api_error_status,
            result: typeof msg.result === 'string' ? msg.result.slice(0, 120) : msg.result,
            stop_reason: msg.stop_reason,
          },
          null,
          2,
        ),
      )
    }
  }
  console.log(`\n[done] scenario=${scenario} total_msgs=${msgCount}`)
}

run().catch((e) => console.error('[fatal]', e))
