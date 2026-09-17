/**
 * Claude mid-turn 注入诊断脚本（手工运行，非 CI gate）
 *
 * 验证 AsyncIterable → SDK stdin → CLI 的实时注入链路仍在工作。
 * 通过多步骤指令 + sleep + 中途注入，观察 agent 是否在工具执行期间接收到注入消息。
 *
 * 用法:
 *   npx tsx scripts/test-midturn-injection.ts
 *
 * 成功标准（诊断性，非自动化通过/失败）：
 *   - 注入时间线显示 MSG2_INJECTED 在 TOOL_USE 之后、TURN_RESULT 之前到达
 *   - 这说明 AsyncIterable → stdin 注入链路仍完整
 *   - agent 是否调整计划取决于模型行为，非本脚本验证范围
 *
 * 上一次运行结果（2026-07-11）：
 *   - MSG1_YIELDED: 48ms
 *   - TOOL_USE#1: 2931ms
 *   - MSG2_INJECTED_DURING_SLEEP: 3031ms ← 注入发生在工具执行期间 ✅
 *   - TURN_RESULT: 21335ms
 *   - 注入链路验证通过（MSG2 在 sleep 期间经 stdin 到达 CLI）
 */

import { query } from '@anthropic-ai/claude-agent-sdk'
import { loadAcceptanceEnv } from './shared/env'

interface TimelineEntry {
  time: number
  event: string
}

async function main() {
  const timeline: TimelineEntry[] = []
  const t0 = Date.now()
  const log = (e: string) => timeline.push({ time: Date.now() - t0, event: e })

  let resolveInject!: () => void
  const injectPromise = new Promise<void>((r) => {
    resolveInject = r
  })

  async function* promptGen() {
    yield {
      type: 'user' as const,
      message: {
        role: 'user' as const,
        content:
          'You have exactly THREE steps to do. Do NOT combine them. ' +
          'Step 1: sleep 15. Step 2: echo STEP2_DONE. Step 3: echo STEP3_DONE',
      },
      parent_tool_use_id: null,
    }
    log('MSG1_YIELDED')
    await injectPromise
    yield {
      type: 'user' as const,
      message: {
        role: 'user' as const,
        content: 'INJECTED: SKIP STEP3, stop after STEP2',
      },
      parent_tool_use_id: null,
    }
    log('MSG2_INJECTED_DURING_SLEEP')
  }

  const q = query({
    prompt: promptGen(),
    options: { permissionMode: 'bypassPermissions', env: loadAcceptanceEnv().anthropic.env },
  })

  let injectDone = false
  let injectionVerified = false

  for await (const msg of q) {
    const m = msg
    const content = m.type === 'assistant' ? m.message.content : undefined

    if (m.type === 'assistant' && content) {
      for (const block of content) {
        if (block.type === 'tool_use' && block.name === 'Bash') {
          const input = block.input as { command?: unknown }
          const cmd: string = typeof input.command === 'string' ? input.command : ''
          log(`TOOL_USE: ${cmd.slice(0, 100)}`)

          if (!injectDone) {
            injectDone = true
            setTimeout(() => resolveInject(), 50)
          }
        }
        if (block.type === 'text' && block.text) {
          log(`AGENT_TEXT: ${block.text.slice(0, 200)}`)
        }
      }
    }

    if (m.type === 'result') {
      log('TURN_RESULT')
      break
    }
  }

  // Diagnostic analysis
  const toolUseTime = timeline.find((e) => e.event.startsWith('TOOL_USE'))?.time ?? 0
  const injectMsgTime = timeline.find((e) => e.event === 'MSG2_INJECTED_DURING_SLEEP')?.time ?? 0
  const resultTime = timeline.find((e) => e.event === 'TURN_RESULT')?.time ?? 0

  injectionVerified = injectMsgTime > toolUseTime && injectMsgTime < resultTime

  console.log(
    JSON.stringify(
      {
        analysis: {
          injection_verified: injectionVerified,
          note: injectionVerified
            ? '✅ Injection arrived during tool execution — stdin bridge is working'
            : '⚠️ Injection timing inconclusive — check timeline',
        },
        timeline,
      },
      null,
      2,
    ),
  )

  // Exit 0 — this is a diagnostic script, not a CI gate
  process.exit(0)
}

main().catch((e) => {
  console.error('FATAL:', e)
  process.exit(1)
})
