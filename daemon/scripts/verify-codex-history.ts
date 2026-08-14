/**
 * Codex history 可读性验证 — 确认 getCodexHistory 能否读到失败 turn 的错误。
 *
 * 已知限制（codex/history.ts TODO）：codex-app-server 不持久化 turn 失败信息——
 * API 错误（401/404）的 turn，thread.read 返回 status="completed"、error=null、
 * items 只含 user。因此失败 turn 的 result-error 无法从 history 读取。
 *
 * 用法：
 *   1. 先跑 verify-codex.ts badkey 创建一个失败 thread
 *   2. 从输出日志拿到 threadId（或用任意已知失败 thread 的 id）
 *   3. npx tsx scripts/verify-codex-history.ts <threadId>
 *
 * 无敏感信息：threadId 是 codex 内部 id，非凭证；不读取 provider env。
 */
import { getCodexHistory } from '../src/runtime/codex/history'

const threadId = process.argv[2]
if (!threadId) {
  console.error('用法: npx tsx scripts/verify-codex-history.ts <threadId>')
  console.error('threadId 从 verify-codex.ts badkey 的运行日志获取')
  process.exit(1)
}

console.log(`查询 codex thread ${threadId} 的历史...`)
const result = await getCodexHistory(threadId)
console.log(`历史消息数: ${result.messages.length}`)
let hasError = false
for (const m of result.messages) {
  const mm = m as { type: string; subtype?: string; is_error?: boolean; result?: string }
  if (mm.type === 'result' && (mm.is_error || mm.subtype !== 'success')) hasError = true
  console.log(
    `  ${mm.type} ${mm.subtype ?? ''} is_error=${mm.is_error ?? ''} :: ${(mm.result ?? '').slice(0, 150)}`,
  )
}
console.log(
  hasError
    ? '✅ history 能读到错误消息'
    : '⚠️ history 读不到错误消息（codex-app-server 不持久化 turn 失败，属已知限制）',
)
process.exit(0)
