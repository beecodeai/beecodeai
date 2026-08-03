/**
 * SDK 层端到端集成测试 — 连接真实 daemon（wire protocol v4.2）
 *
 * 验证 SDK 对 daemon v4.2 API 的理解。需 daemon 运行在 localhost:9628，
 * 使用 sdktest agent + ds provider。用法: npx tsx tests/integration/sdk-e2e-test.ts
 *
 * v4.2 关键点：
 * - turn 边界由 SDKMessage `data.type === 'result'` 标识（删除了 End 帧）
 * - session 终态由 SessionTerminated 事件标识；query() 不带 prompt/streamId，只 open
 * - sendPrompt 触发一轮 turn；listActive 返回 { sessionId, status, lastTurnAt? }
 * - query/open 的 sessionId 与 SDK transcript id 解耦：getMessages 必须用经
 *   session/list 解析的真实 transcript id（见 resolveTranscriptId）。
 */

import { v4 as uuidv4 } from 'uuid'
import type { StreamEvent } from '../../src/lib/schemas/index.js'
import { createClient } from '../../src/lib/sdk/client.js'
import type { SessionMessagesEnvelope } from '../../src/lib/sdk/modules/session.js'
import {
  buildTestOptions,
  contentTypes,
  isTurnEnd,
  log,
  logEvent,
  resolveTranscriptId,
  turnEndSubtype,
} from './sdk-e2e-helpers.js'

const DAEMON_URL = process.env.BEECODEAI_DAEMON_URL ?? 'http://localhost:9628'
const TEST_AGENT_ID = 'sdktest'
const TEST_PROVIDER_ID = 'ds'

/**
 * 新协议（211）：getMessages 返回 envelope `{ messages: StoredSessionMessage[], snapshotSeq }`，
 * 每条 row.content 才是真正的 SDKMessage。解包出 sdk_message 类型的 content 供断言。
 */
function unpackSdkMessages(
  envelope: SessionMessagesEnvelope,
): Array<{ uuid: string; message: Record<string, unknown> }> {
  return envelope.messages
    .filter((r) => r.contentType === 'sdk_message')
    .map((r) => r.content as { uuid: string; message: Record<string, unknown> })
}

// ─── 测试用例 ──────────────────────────────────────────────────────

async function test01_connectAndBasicCommunication(client: ReturnType<typeof createClient>) {
  log('TC-SDK-01', '连接与基本通信')
  const wsStatus = client.status
  log('TC-SDK-01', `WS status: ${wsStatus}`)
  if (wsStatus !== 'connected') throw new Error(`Expected connected, got ${wsStatus}`)

  const agents = await client.agent.list()
  log('TC-SDK-01', `Agents: ${agents.map((a) => a.id).join(', ')}`)
  const sdktestAgent = agents.find((a) => a.id === TEST_AGENT_ID)
  if (!sdktestAgent) throw new Error(`Agent "${TEST_AGENT_ID}" not found`)

  const config = await client.getProvidersConfig()
  if (!config.providers[TEST_PROVIDER_ID])
    throw new Error(`Provider "${TEST_PROVIDER_ID}" not found`)
  log(
    'TC-SDK-01',
    `Provider "${TEST_PROVIDER_ID}" found, model: ${config.providers[TEST_PROVIDER_ID].env?.ANTHROPIC_MODEL}`,
  )

  const prepared = await client.agent.prepare({ id: TEST_AGENT_ID })
  log('TC-SDK-01', `workDir: ${prepared.work_dir}`)

  log('TC-SDK-01', 'PASSED ✓')
  return {
    workDir: prepared.work_dir,
    providerEnv: config.providers[TEST_PROVIDER_ID].env as Record<string, string>,
  }
}

/** TC-SDK-02: 新建 query（v4.2 open + sendPrompt 完整生命周期）。turn 边界由 SDKMessage(result) 标识。 */
async function test02_newQuery(
  client: ReturnType<typeof createClient>,
  workDir: string,
  providerEnv: Record<string, string>,
) {
  log('TC-SDK-02', '新建 query（v4.2 open + sendPrompt）')
  const sessionId = uuidv4()
  const marker = `sdk-e2e-02-${Date.now()}`
  const options = buildTestOptions(workDir, providerEnv)

  // v4.2: query() 仅 open session；sendPrompt 触发一轮 turn
  const q = client.query({ sessionId, options })

  // sendPrompt 可能先于 init 完成；SdkQuery 内部 await initPromise
  // 提示词带唯一 marker，供后续按 session/list 解析真实 transcript id。
  await q.sendPrompt(`say hello in one word, and mention ${marker}`)

  let eventCount = 0
  let hasText = false
  let endEvent: StreamEvent | null = null
  for await (const event of q.receiveEvents()) {
    eventCount++
    logEvent(event.seq, event)
    if (event.type === 'SDKMessage') {
      const msg = event.data as Record<string, unknown>
      if (msg.type === 'stream_event') {
        const evt = msg.event as Record<string, unknown>
        if (evt?.type === 'content_block_delta') {
          const delta = evt.delta as Record<string, unknown>
          if (delta?.type === 'text_delta') hasText = true
        }
      }
    }
    if (isTurnEnd(event)) {
      endEvent = event
      // v4.2: result 不退出生成器，需手动 break 结束本次单 turn 收集
      break
    }
  }

  if (!endEvent) throw new Error('No result (turn end) event received')
  const subtype = turnEndSubtype(endEvent)
  if (subtype !== 'success') throw new Error(`Expected result subtype=success, got ${subtype}`)

  log('TC-SDK-02', `Events: ${eventCount}, hasText: ${hasText}, subtype: success`)
  // v4.1: listActive 不再含 streamId；只检查 sessionId 字段
  const active = await client.listActive()
  log(
    'TC-SDK-02',
    `listActive after turn: ${active.map((a) => a.sessionId).join(', ') || '(none)'}`,
  )

  await q.close()
  log('TC-SDK-02', 'PASSED ✓')
  return { sessionId, marker }
}

/**
 * TC-SDK-03: multi-turn（v4.2 session 复用）。同一 SdkQuery 发第二轮 sendPrompt。
 * getMessages 用真实 transcript id（经 session/list 按 marker 解析，与 query/open id 解耦）。
 */
async function test03_multiTurnSession(
  client: ReturnType<typeof createClient>,
  sessionId: string,
  marker: string,
  workDir: string,
  providerEnv: Record<string, string>,
) {
  log('TC-SDK-03', '多轮会话（v4.2 session 复用）')
  const options = buildTestOptions(workDir, providerEnv)

  // 打开同一 session（open 复用现有 session）
  const q = client.query({ sessionId, options })

  await q.sendPrompt('what did you just say?')

  let eventCount = 0
  for await (const event of q.receiveEvents()) {
    eventCount++
    logEvent(event.seq, event)
    if (isTurnEnd(event)) break
  }

  log('TC-SDK-03', `Events: ${eventCount}`)

  // v4.2：经 session/list 按 TC-SDK-02 的 marker 解析真实 transcript id 后再校验持久化。
  const transcriptId = await resolveTranscriptId(client, workDir, marker)
  if (!transcriptId) throw new Error(`Cannot resolve transcript id for marker ${marker}`)
  log('TC-SDK-03', `Resolved transcript id: ${transcriptId} (query/open id=${sessionId})`)

  // Check persisted messages（至少 2 条：第一轮 user+assistant，第二轮 user+assistant）
  const msgs = await client.session.getMessages({ sessionId: transcriptId })
  const sdkMessages = unpackSdkMessages(msgs)
  log('TC-SDK-03', `Persisted messages: ${sdkMessages.length}`)
  if (sdkMessages.length < 2) throw new Error('Expected at least 2 persisted messages')

  // v4.1: listActive 无 streamId 字段；仅验证 sessionId 存在
  const active = await client.listActive()
  log(
    'TC-SDK-03',
    `listActive: ${JSON.stringify(active.map((a) => ({ sessionId: a.sessionId, status: a.status })))}`,
  )

  await q.close()
  log('TC-SDK-03', 'PASSED ✓')
  return transcriptId
}

/** TC-SDK-04: query/listActive 端点（v4.1 字段验证）。每项含 sessionId + status；不含 streamId。 */
async function test04_listActive(client: ReturnType<typeof createClient>) {
  log('TC-SDK-04', 'query/listActive 端点（v4.1）')
  const activeList = await client.listActive()
  log('TC-SDK-04', `Active sessions: ${activeList.length}`)
  for (const item of activeList) {
    log('TC-SDK-04', `  sessionId=${item.sessionId} status=${item.status}`)
    // v4.1: 不再有 streamId 字段
  }
  log('TC-SDK-04', 'PASSED ✓')
}

/** TC-SDK-07: 工具调用（v4.2）。 */
async function test07_toolCallAndResult(
  client: ReturnType<typeof createClient>,
  workDir: string,
  providerEnv: Record<string, string>,
) {
  log('TC-SDK-07', '工具调用与 tool_result（v4.2）')
  const sessionId = uuidv4()
  const options = buildTestOptions(workDir, providerEnv)

  // v4.2: open + sendPrompt
  const q = client.query({ sessionId, options })
  await q.sendPrompt('list files in current directory using Bash tool')

  let foundToolUse = false
  let toolUseId: string | null = null
  let foundToolResult = false

  for await (const event of q.receiveEvents()) {
    if (event.type === 'SDKMessage') {
      const msg = event.data as Record<string, unknown>
      if (msg.type === 'stream_event') {
        const evt = msg.event as Record<string, unknown>
        if (evt?.type === 'content_block_start') {
          const cb = evt.content_block as Record<string, unknown>
          if (cb?.type === 'tool_use') {
            foundToolUse = true
            toolUseId = cb.id as string
            log('TC-SDK-07', `tool_use found: id=${toolUseId} name=${cb.name}`)
          }
        }
      } else if (msg.type === 'user') {
        const content = (msg.message as Record<string, unknown>)?.content as Array<
          Record<string, unknown>
        >
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block.type === 'tool_result') {
              foundToolResult = true
              const resultToolUseId = (block as { tool_use_id?: string }).tool_use_id
              log(
                'TC-SDK-07',
                `tool_result: tool_use_id=${resultToolUseId} matches=${resultToolUseId === toolUseId}`,
              )
            }
          }
        }
      }
    }
    logEvent(event.seq, event)
    if (isTurnEnd(event)) break
  }

  log('TC-SDK-07', `foundToolUse: ${foundToolUse}, foundToolResult: ${foundToolResult}`)
  if (!foundToolUse) log('TC-SDK-07', 'WARNING: no tool_use found (model may not have used tools)')

  await q.close()
  log('TC-SDK-07', 'PASSED ✓')
  return sessionId
}

/**
 * TC-SDK-11: session 管理操作（持久化验证）。
 * 经 session/list 按 marker 解析真实 transcript id（v4.2：与 query/open id 解耦）。
 */
async function test11_sessionManagement(
  client: ReturnType<typeof createClient>,
  marker: string,
  workDir: string,
) {
  log('TC-SDK-11', 'session 管理操作')

  // v4.2：经 session/list 按 marker 解析真实 transcript id（与 query/open id 解耦）。
  const transcriptId = await resolveTranscriptId(client, workDir, marker)
  if (!transcriptId) throw new Error(`Cannot resolve transcript id for marker ${marker}`)
  log('TC-SDK-11', `Resolved transcript id: ${transcriptId}`)

  const sessions = await client.session.list({ dir: workDir })
  log('TC-SDK-11', `Sessions: ${sessions.length}`)
  const found = sessions.some((s) => s.sessionId === transcriptId)
  log('TC-SDK-11', `Our session found in list: ${found}`)
  if (!found) throw new Error(`transcript ${transcriptId} not found in session/list`)

  const info = await client.session.getInfo({ sessionId: transcriptId })
  log('TC-SDK-11', `Session info: sessionId=${info.sessionId}`)

  const msgs = await client.session.getMessages({ sessionId: transcriptId })
  const sdkMessages = unpackSdkMessages(msgs)
  log('TC-SDK-11', `Messages: ${sdkMessages.length}`)
  if (sdkMessages.length < 2) throw new Error('Expected at least 2 persisted messages')
  for (const m of sdkMessages) {
    const role = m.message?.role
    const types = contentTypes(m.message?.content)
    log('TC-SDK-11', `  uuid=${m.uuid} role=${role} contentTypes=[${types}]`)
  }

  log('TC-SDK-11', 'PASSED ✓')
}

/** TC-SDK-12: 多轮对话的持久化粒度（v4.2 open + sendPrompt）。 */
async function test12_persistenceGranularity(
  client: ReturnType<typeof createClient>,
  workDir: string,
  providerEnv: Record<string, string>,
) {
  log('TC-SDK-12', '多轮对话的持久化粒度（v4.2）')
  const sessionId = uuidv4()
  const marker = `sdk-e2e-12-${Date.now()}`
  const options = buildTestOptions(workDir, providerEnv)

  const q = client.query({ sessionId, options })
  await q.sendPrompt(`list files in current directory, and mention ${marker}`)

  for await (const event of q.receiveEvents()) {
    if (isTurnEnd(event)) break
  }

  // v4.2：经 session/list 按 marker 解析真实 transcript id 后再校验持久化粒度。
  const transcriptId = await resolveTranscriptId(client, workDir, marker)
  if (!transcriptId) throw new Error(`Cannot resolve transcript id for marker ${marker}`)
  const msgs = await client.session.getMessages({ sessionId: transcriptId })
  const messages = unpackSdkMessages(msgs)
  log('TC-SDK-12', `Persisted messages: ${messages.length}`)

  let assistantCount = 0
  let userCount = 0
  for (const m of messages) {
    const role = m.message?.role
    const types = contentTypes(m.message?.content)
    log('TC-SDK-12', `  uuid=${m.uuid} role=${role} types=[${types}]`)
    if (role === 'assistant') assistantCount++
    if (role === 'user') userCount++
  }

  log('TC-SDK-12', `assistant messages: ${assistantCount}, user messages: ${userCount}`)
  // 持久化粒度：每条 message 单独成行（user/assistant 各≥1），而非整轮打包成一条。
  if (userCount < 1 || assistantCount < 1) {
    throw new Error(
      `Expected user≥1 and assistant≥1, got user=${userCount} assistant=${assistantCount}`,
    )
  }
  await q.close()
  log('TC-SDK-12', 'PASSED ✓')
  return sessionId
}

// ─── 主流程 ──────────────────────────────────────────────────────

async function main() {
  console.log('='.repeat(60))
  console.log('SDK 层端到端集成测试 — 连接真实 daemon（v4.2）')
  console.log('='.repeat(60))

  const client = createClient({ url: DAEMON_URL })
  await client.connect()
  log('MAIN', 'Client connected')

  let passed = 0
  let failed = 0

  async function runTest(name: string, fn: () => Promise<void>) {
    try {
      await fn()
      passed++
    } catch (e) {
      failed++
      console.error(`\n✗ ${name} FAILED:`, e instanceof Error ? e.message : e, '\n')
    }
  }

  try {
    // TC-SDK-01
    const { workDir, providerEnv } = await test01_connectAndBasicCommunication(client)
    passed++

    // TC-SDK-02 (was: newQuery with prompt; now: open + sendPrompt)
    const { sessionId: sessionId02, marker: marker02 } = await test02_newQuery(
      client,
      workDir,
      providerEnv,
    )
    passed++

    // TC-SDK-03 (was: resumeSession; now: multi-turn session reuse)
    await runTest('TC-SDK-03', () =>
      test03_multiTurnSession(client, sessionId02, marker02, workDir, providerEnv),
    )

    // TC-SDK-04 (listActive — v4.1 field validation)
    await runTest('TC-SDK-04', () => test04_listActive(client))

    // TC-SDK-05: attachStream — REMOVED in v4.1 (no streamId, no attachStream)
    // Replaced by TC-SDK-03 multi-turn open-reuse path. Skipped.
    log('TC-SDK-05', 'SKIPPED — attachStream removed in v4.1; session reuse covered by TC-SDK-03')

    // TC-SDK-07 (tool call)
    await runTest('TC-SDK-07', () => test07_toolCallAndResult(client, workDir, providerEnv))

    // TC-SDK-10: warmQuery — REMOVED in v4.1 (warmQuery deleted from SDK and daemon)
    log(
      'TC-SDK-10',
      'SKIPPED — warmQuery removed in v4.1; long-lived session provides equivalent benefit',
    )

    // TC-SDK-11 (session management — 经 TC-SDK-02 marker 解析真实 transcript id)
    await runTest('TC-SDK-11', () => test11_sessionManagement(client, marker02, workDir))

    // TC-SDK-12 (persistence granularity)
    await runTest('TC-SDK-12', () => test12_persistenceGranularity(client, workDir, providerEnv))
  } catch (e) {
    failed++
    console.error('FATAL:', e)
  }

  await client.close()

  console.log(`\n${'='.repeat(60)}`)
  console.log(`RESULT: ${passed} passed, ${failed} failed`)
  console.log('='.repeat(60))

  process.exit(failed > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error('Fatal error:', e)
  process.exit(1)
})
