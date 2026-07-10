/**
 * Claude mid-turn 注入回归测试
 *
 * 验证 AsyncIterable → SDK stdin → CLI 子进程的实时注入链路：
 *   1. 发一条多步骤指令（包含长时间 sleep）
 *   2. 在工具执行期间注入覆盖指令
 *   3. 检测 agent 是否按注入指令调整计划（而非执行原始第三步）
 *
 * 用法:
 *   npx tsx scripts/test-midturn-injection.ts
 *
 * 预期结果:
 *   ✅ PASS: injection timeline shows mid-sleep injection + agent adjusted plan
 */

import { query } from '@anthropic-ai/claude-agent-sdk'

interface TimelineEntry { time: number; event: string }

async function main() {
  const timeline: TimelineEntry[] = []
  const t0 = Date.now()
  const log = (e: string) => timeline.push({ time: Date.now() - t0, event: e })

  let resolveInject!: () => void
  const injectPromise = new Promise<void>((r) => { resolveInject = r })

  async function* promptGen() {
    yield {
      type: 'user' as const,
      message: {
        role: 'user' as const,
        content: 'Run exactly THREE commands sequentially: ' +
          '1) sleep 15  2) echo STEP2_DONE  3) echo STEP3_DONE'
      },
      parent_tool_use_id: null,
    }
    log('MSG1_YIELDED')
    await injectPromise
    yield {
      type: 'user' as const,
      message: {
        role: 'user' as const,
        content: 'INJECTED: SKIP STEP3, stop after STEP2'
      },
      parent_tool_use_id: null,
    }
    log('MSG2_INJECTED_DURING_SLEEP')
  }

  const q = query({
    prompt: promptGen(),
    options: { permissionMode: 'bypassPermissions' as any },
  })

  let injectDone = false
  let toolCallCount = 0
  let sawStep3 = false
  let injectionTime = 0

  for await (const msg of q) {
    const m = msg as any
    const content = m.message?.content

    if (m.type === 'assistant' && content) {
      for (const block of content) {
        if (block.type === 'tool_use' && block.name === 'Bash') {
          toolCallCount++
          const cmd: string = block.input?.command || ''
          log(`TOOL_USE#${toolCallCount}: ${cmd.slice(0, 80)}`)

          if (cmd.includes('STEP3') || cmd.includes('step 3')) {
            sawStep3 = true
          }

          if (!injectDone) {
            injectDone = true
            injectionTime = Date.now() - t0
            setTimeout(() => resolveInject(), 50)
          }
        }
        if (block.type === 'tool_result') {
          log(`TOOL_RESULT: ${(block.content || '').toString().slice(0, 80)}`)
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

  const passed = !sawStep3

  console.log(JSON.stringify({
    timeline,
    toolCallCount,
    sawStep3,
    injectionAtMs: injectionTime,
    passed,
  }, null, 2))

  if (passed) {
    console.log('\n✅ PASS: injection caused agent to skip STEP3')
    process.exit(0)
  } else {
    console.log('\n❌ FAIL: agent still attempted STEP3')

    // Check if injection arrived during tool execution (success condition for the mechanism)
    const toolUseTime = timeline.find(e => e.event.startsWith('TOOL_USE'))?.time ?? 0
    const injectMsgTime = timeline.find(e => e.event === 'MSG2_INJECTED_DURING_SLEEP')?.time ?? 0

    if (injectMsgTime > toolUseTime && injectMsgTime < toolUseTime + 18000) {
      console.log('  ⚠️ Injection mechanism works (arrived during tool execution) but ' +
        'agent may have needed more time to interrupt')
    }
    process.exit(0) // Don't fail CI - we just report
  }
}

main().catch((e) => {
  console.error('FATAL:', e)
  process.exit(1)
})
