/**
 * 复现 Bug：直接捕获 daemon 发送的原始 SDKMessage
 *
 * 绕过状态机，直接监听 SDK 事件流，记录 Skill 工具调用和图片相关的所有原始消息。
 * 用于诊断哪些消息被错误地处理为用户消息。
 */
import { v4 as uuidv4 } from 'uuid'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createClient } from '@/lib/sdk/client.js'

const DAEMON_HOST = process.env.BEECODEAI_DAEMON_HOST ?? '127.0.0.1:9688'
const DAEMON_URL = `http://${DAEMON_HOST}`
const TEST_AGENT_ID = 'sdktest'
const TEST_PROVIDER_ID = 'ds'

interface RawEventRecord {
  seq: number | undefined
  type: string
  data: unknown
}

function logEventRecord(rec: RawEventRecord) {
  const msg = rec.data as Record<string, unknown>
  const msgType = msg?.type as string

  if (msgType === 'stream_event') {
    const evt = msg.event as Record<string, unknown>
    const evtType = evt?.type as string
    if (evtType === 'content_block_start') {
      const cb = evt.content_block as Record<string, unknown>
      console.log(
        `  [seq=${rec.seq}] stream_event: content_block_start index=${evt.index} type=${cb?.type} name=${cb?.name ?? ''} id=${cb?.id ?? ''}`,
      )
    } else if (evtType === 'content_block_delta') {
      const delta = evt.delta as Record<string, unknown>
      console.log(
        `  [seq=${rec.seq}] stream_event: content_block_delta index=${evt.index} delta_type=${delta?.type}`,
      )
    } else if (evtType === 'content_block_stop') {
      console.log(`  [seq=${rec.seq}] stream_event: content_block_stop index=${evt.index}`)
    } else if (evtType === 'message_start') {
      const message = evt.message as Record<string, unknown>
      console.log(`  [seq=${rec.seq}] stream_event: message_start id=${message?.id}`)
    } else if (evtType === 'message_delta') {
      console.log(`  [seq=${rec.seq}] stream_event: message_delta`)
    } else if (evtType === 'message_stop') {
      console.log(`  [seq=${rec.seq}] stream_event: message_stop`)
    }
  } else if (msgType === 'assistant') {
    const message = msg.message as Record<string, unknown>
    const content = message?.content as Array<Record<string, unknown>> | undefined
    const contentTypes = content?.map((c) => c.type).join(', ') ?? '(none)'
    const parentId = msg.parent_tool_use_id
    console.log(
      `  [seq=${rec.seq}] ASSISTANT message: content=[${contentTypes}] parent_tool_use_id=${parentId}`,
    )
    if (content) {
      for (const c of content) {
        if (c.type === 'tool_use') {
          console.log(
            `    tool_use: name=${c.name} id=${c.id} input=${JSON.stringify(c.input).slice(0, 200)}`,
          )
        } else if (c.type === 'text') {
          console.log(`    text: "${(c.text as string)?.slice(0, 100)}..."`)
        } else if (c.type === 'thinking') {
          console.log(`    thinking: "${(c.thinking as string)?.slice(0, 60)}..."`)
        } else {
          console.log(`    ${c.type}: ${JSON.stringify(c).slice(0, 200)}`)
        }
      }
    }
  } else if (msgType === 'user') {
    const message = msg.message as Record<string, unknown>
    const content = message?.content
    const parentId = msg.parent_tool_use_id
    if (typeof content === 'string') {
      console.log(
        `  [seq=${rec.seq}] USER message: content=STRING "${content.slice(0, 100)}${content.length > 100 ? '...' : ''}" parent_tool_use_id=${parentId}`,
      )
    } else if (Array.isArray(content)) {
      const contentTypes = content.map((c) => (c as Record<string, unknown>).type).join(', ')
      console.log(
        `  [seq=${rec.seq}] USER message: content=[${contentTypes}] parent_tool_use_id=${parentId}`,
      )
      for (const c of content) {
        const block = c as Record<string, unknown>
        if (block.type === 'tool_result') {
          const trContent = block.content
          if (typeof trContent === 'string') {
            console.log(
              `    tool_result: tool_use_id=${block.tool_use_id} content=STRING "${trContent.slice(0, 200)}${trContent.length > 200 ? '...' : ''}"`,
            )
          } else if (Array.isArray(trContent)) {
            const nested = trContent.map((tc: Record<string, unknown>) => tc.type).join(', ')
            console.log(`    tool_result: tool_use_id=${block.tool_use_id} content=[${nested}]`)
            for (const tc of trContent) {
              const nestedBlock = tc as Record<string, unknown>
              if (nestedBlock.type === 'image') {
                const dataLen = ((nestedBlock.data as string) ?? '').length
                console.log(`      image: mimeType=${nestedBlock.mimeType} dataLen=${dataLen}`)
              } else if (nestedBlock.type === 'text') {
                console.log(`      text: "${(nestedBlock.text as string)?.slice(0, 100)}..."`)
              } else {
                console.log(
                  `      ${nestedBlock.type}: ${JSON.stringify(nestedBlock).slice(0, 200)}`,
                )
              }
            }
          } else {
            console.log(
              `    tool_result: tool_use_id=${block.tool_use_id} content=${JSON.stringify(trContent).slice(0, 200)}`,
            )
          }
        } else if (block.type === 'text') {
          console.log(`    text: "${(block.text as string)?.slice(0, 100)}..."`)
        } else if (block.type === 'image') {
          const source = block.source as Record<string, unknown> | undefined
          const dataLen = ((source?.data as string) ?? '').length
          console.log(
            `    image: source_type=${source?.type} media_type=${source?.media_type} dataLen=${dataLen}`,
          )
        } else {
          console.log(`    ${block.type}: ${JSON.stringify(block).slice(0, 200)}`)
        }
      }
    } else {
      console.log(
        `  [seq=${rec.seq}] USER message: content=${JSON.stringify(content).slice(0, 100)} parent_tool_use_id=${parentId}`,
      )
    }
  } else if (msgType === 'result') {
    console.log(
      `  [seq=${rec.seq}] RESULT: subtype=${msg.subtype} is_error=${msg.is_error} result="${(msg.result as string)?.slice(0, 100)}..."`,
    )
  } else if (msgType === 'system') {
    console.log(`  [seq=${rec.seq}] SYSTEM: subtype=${msg.subtype}`)
  } else if (msgType === 'tool_progress') {
    console.log(
      `  [seq=${rec.seq}] TOOL_PROGRESS: tool_name=${msg.tool_name} elapsed=${msg.elapsed_time_seconds}s`,
    )
  } else {
    console.log(`  [seq=${rec.seq}] ${msgType}: ${JSON.stringify(msg).slice(0, 200)}`)
  }
}

async function captureEventsForPrompt(
  client: ReturnType<typeof createClient>,
  workDir: string,
  providerEnv: Record<string, string>,
  prompt: string,
  testLabel: string,
): Promise<RawEventRecord[]> {
  const sessionId = uuidv4()
  const options = {
    cwd: workDir,
    includePartialMessages: true,
    settingSources: ['user', 'project', 'local'] as const,
    env: providerEnv,
    model: providerEnv.ANTHROPIC_MODEL,
    permissionMode: 'bypassPermissions' as const,
    allowDangerouslySkipPermissions: true,
  }

  console.log(`\n\n${'='.repeat(80)}`)
  console.log(`TEST: ${testLabel}`)
  console.log(`PROMPT: "${prompt}"`)
  console.log(`SESSION: ${sessionId}`)
  console.log(`${'='.repeat(80)}`)

  const q = client.query({ sessionId, options })
  await q.sendPrompt(prompt)

  const events: RawEventRecord[] = []
  for await (const event of q.receiveEvents()) {
    const rec: RawEventRecord = { seq: event.seq, type: event.type, data: event.data }
    events.push(rec)
    logEventRecord(rec)

    // Turn 结束判断
    if (event.type === 'SDKMessage') {
      const msg = event.data as { type?: string }
      if (msg.type === 'result') {
        console.log(`\n--- Turn 结束 ---`)
        break
      }
    }
  }

  await q.close()
  return events
}

describe('repro: 原始 SDKMessage 捕获', () => {
  let client: ReturnType<typeof createClient>
  let workDir: string
  let providerEnv: Record<string, string>

  beforeAll(async () => {
    // 检查 daemon
    try {
      const r = await fetch(`http://${DAEMON_HOST}/api/agent/list`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
    } catch (e) {
      throw new Error(`daemon 不可达 (${DAEMON_HOST}): ${(e as Error).message}`)
    }

    client = createClient({ url: DAEMON_URL })
    await client.connect() // 建立 WS 连接

    const prepared = await client.agent.prepare({ id: TEST_AGENT_ID })
    workDir = prepared.work_dir

    const config = await client.getProvidersConfig()
    if (!config.providers[TEST_PROVIDER_ID]) {
      throw new Error(`Provider "${TEST_PROVIDER_ID}" 未在 daemon 中注册`)
    }
    providerEnv = config.providers[TEST_PROVIDER_ID].env as Record<string, string>
    console.log(`\n准备完成: workDir=${workDir} model=${providerEnv.ANTHROPIC_MODEL}`)
  })

  afterAll(async () => {
    if (client) {
      try {
        await (client as unknown as { destroy: () => Promise<void> }).destroy?.()
      } catch {
        /* */
      }
    }
  })

  it('1) 普通文本对话 - 基线', async () => {
    const events = await captureEventsForPrompt(
      client,
      workDir,
      providerEnv,
      '回答一个字：好',
      '基线文本对话',
    )

    // 基线：应该只有 assistant + result 消息
    const userMsgs = events.filter(
      (e) => e.type === 'SDKMessage' && (e.data as { type?: string }).type === 'user',
    )
    console.log(`\n基线 USER 消息数: ${userMsgs.length}`)
    // 普通文本对话不应有 user 消息
    expect(userMsgs.length).toBe(0)
  })

  it('2) Bash 工具调用 - 检查 tool_result 消息格式', async () => {
    const events = await captureEventsForPrompt(
      client,
      workDir,
      providerEnv,
      '使用 Bash 工具执行 echo hello_world，必须用工具，不要直接回答',
      'Bash 工具调用',
    )

    // 找到所有 user 消息（应包含 tool_result）
    const userMsgs = events.filter(
      (e) => e.type === 'SDKMessage' && (e.data as { type?: string }).type === 'user',
    )
    console.log(`\nBash 工具 USER 消息数: ${userMsgs.length}`)
    for (const um of userMsgs) {
      const msg = um.data as Record<string, unknown>
      const content = (msg.message as Record<string, unknown>)?.content
      console.log(`  content 类型: ${typeof content}`)
      if (typeof content === 'string') {
        console.log(`  ⚠️ content 是纯字符串: "${content.slice(0, 200)}"`)
      } else if (Array.isArray(content)) {
        for (const c of content) {
          const block = c as Record<string, unknown>
          if (block.type === 'tool_result') {
            const trContent = block.content
            console.log(`  tool_result content 类型: ${typeof trContent}`)
            if (typeof trContent === 'string') {
              console.log(`  ⚠️ tool_result.content 是纯字符串: "${trContent.slice(0, 200)}"`)
            } else if (Array.isArray(trContent)) {
              console.log(
                `  tool_result.content 是数组: [${trContent.map((tc: Record<string, unknown>) => tc.type).join(', ')}]`,
              )
            }
          }
        }
      }
    }
  })

  it('3) Skill 工具调用 - 检查消息序列', async () => {
    const events = await captureEventsForPrompt(
      client,
      workDir,
      providerEnv,
      '请使用 Skill 工具调用 web-search skill，搜索"TypeScript best practices"。必须使用 Skill 工具。',
      'Skill 工具调用',
    )

    // 找到所有 user 消息
    const userMsgs = events.filter(
      (e) => e.type === 'SDKMessage' && (e.data as { type?: string }).type === 'user',
    )
    console.log(`\nSkill 调用 USER 消息数: ${userMsgs.length}`)
    for (const um of userMsgs) {
      const msg = um.data as Record<string, unknown>
      const content = (msg.message as Record<string, unknown>)?.content
      if (typeof content === 'string') {
        console.log(`  ⚠️ USER content 是纯字符串: "${content.slice(0, 300)}"`)
      } else if (Array.isArray(content)) {
        for (const c of content) {
          const block = c as Record<string, unknown>
          console.log(`  block type=${block.type}`)
          if (block.type === 'text') {
            console.log(`    ⚠️ TEXT: "${(block.text as string)?.slice(0, 200)}"`)
          } else if (block.type === 'tool_result') {
            const trContent = block.content
            if (typeof trContent === 'string') {
              console.log(`    tool_result STRING: "${trContent.slice(0, 200)}"`)
            } else if (Array.isArray(trContent)) {
              console.log(
                `    tool_result ARRAY: [${trContent.map((tc: Record<string, unknown>) => tc.type).join(', ')}]`,
              )
            }
          }
        }
      }
    }
  })

  it('4) Agent (子代理) 工具调用 - 检查消息序列', async () => {
    const events = await captureEventsForPrompt(
      client,
      workDir,
      providerEnv,
      '请使用 Agent 工具启动一个子代理来执行: echo subagent_test_ok。必须使用 Agent 工具，不要自己执行。',
      'Agent 子代理调用',
    )

    const userMsgs = events.filter(
      (e) => e.type === 'SDKMessage' && (e.data as { type?: string }).type === 'user',
    )
    const systemMsgs = events.filter((e) => {
      const msg = e.data as { type?: string; subtype?: string }
      return msg.type === 'system' && msg.subtype?.startsWith('task_')
    })
    console.log(`\nAgent 调用 USER 消息数: ${userMsgs.length}`)
    console.log(`Agent 调用 task_* SYSTEM 消息数: ${systemMsgs.length}`)
    for (const um of userMsgs) {
      const msg = um.data as Record<string, unknown>
      console.log(`  parent_tool_use_id=${msg.parent_tool_use_id}`)
      const content = (msg.message as Record<string, unknown>)?.content
      if (typeof content === 'string') {
        console.log(`  ⚠️ content 是纯字符串: "${content.slice(0, 200)}"`)
      }
    }
  })
})
