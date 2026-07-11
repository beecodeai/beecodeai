/**
 * steer POC: 验证 turn.steer() 在 app-server 中的实际语义。
 *
 * 结论: steer 是真 mid-turn 注入。Mimo + Responses API 端到端验证通过。
 *
 * 已知兼容性:
 *   Mimo (mimo-v2.5-pro) + wire_api="responses"  ✅ 已验证
 *   DeepSeek (deepseek-v4-pro) + wire_api="responses"  ❌ 不支持 /v1/responses
 *   Codex 已废弃 wire_api="chat"
 *
 * 运行方式 (Mimo):
 *   CODEX_API_KEY=tp-... CODEX_MODEL=mimo-v2.5-pro \
 *     CODEX_BASE_URL=https://token-plan-cn.xiaomimimo.com/v1 \
 *     tsx tests/runtime/codex/steer-poc.ts
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createClient } from 'codex-app-server-client'

/** 为非内置模型生成临时 model-catalog.json */
function ensureModelCatalog(model: string, workdir: string): string | null {
  const catalogPath = join(workdir, 'model-catalog.json')
  const catalog = {
    models: [
      {
        slug: model,
        display_name: model,
        description: `${model} (POC)`,
        default_reasoning_level: 'high',
        supported_reasoning_levels: [
          { effort: 'none', description: 'No thinking' },
          { effort: 'high', description: 'Thinking' },
        ],
        shell_type: 'shell_command',
        visibility: 'list',
        supported_in_api: true,
        priority: 0,
        base_instructions: 'You are a coding assistant.',
        supports_reasoning_summaries: true,
        default_reasoning_summary: 'none',
        support_verbosity: false,
        truncation_policy: { mode: 'bytes', limit: 10000 },
        supports_parallel_tool_calls: false,
        supports_image_detail_original: false,
        context_window: 1000000,
        max_context_window: 1000000,
        effective_context_window_percent: 95,
        experimental_supported_tools: [],
        input_modalities: ['text'],
        supports_search_tool: false,
      },
    ],
  }
  writeFileSync(catalogPath, JSON.stringify(catalog))
  return catalogPath
}

async function main() {
  const apiKey = process.env.CODEX_API_KEY
  if (!apiKey) {
    console.error('❌ CODEX_API_KEY env required')
    process.exit(1)
  }

  const baseUrl = process.env.CODEX_BASE_URL || undefined
  const rawModel = process.env.CODEX_MODEL
  if (!rawModel) {
    console.error('❌ CODEX_MODEL env required (e.g. mimo-v2.5-pro)')
    process.exit(1)
  }
  const model = rawModel.replace(/\[\d+k?\]$/, '')
  const wire = process.env.CODEX_WIRE || 'responses'

  // 工作目录: 创建 /tmp 用于 steer 注入测试的文件
  const workdir = process.cwd()
  const tmpDir = join(workdir, 'tmp')
  mkdirSync(tmpDir, { recursive: true })

  const providerId = 'poc-beecodeai'
  const args = [
    'app-server',
    '--listen',
    'stdio://',
    '--config',
    `model_providers.${providerId}.name="beecodeai"`,
    '--config',
    `model_providers.${providerId}.requires_openai_auth=true`,
    '--config',
    `model_providers.${providerId}.env_key="CODEX_API_KEY"`,
    '--config',
    `model_provider="${providerId}"`,
    '--config',
    'web_search="disabled"',
    '--config',
    `model="${model}"`,
  ]
  if (baseUrl) {
    args.push(
      '--config',
      `model_providers.${providerId}.base_url="${baseUrl}"`,
      '--config',
      `model_providers.${providerId}.wire_api="${wire}"`,
    )
  }

  // 为非内置模型生成 catalog
  const catalogPath = ensureModelCatalog(model, tmpDir)
  if (catalogPath) {
    args.push('--config', `model_catalog_json="${catalogPath}"`)
  }

  console.error(`=== steer POC ===`)
  console.error(`model=${model} base_url=${baseUrl ?? 'default'} wire=${wire}\n`)

  const t0 = Date.now()
  const nowMs = () => Date.now() - t0
  const ts = (label: string) => console.error(`[${String(nowMs()).padStart(6)}ms] ${label}`)
  const timeStr = () => String(nowMs()).padStart(6)

  ts('creating client...')
  const client = await createClient({
    clientInfo: { name: 'steer-poc', version: '0.1.0' },
    env: { ...process.env, CODEX_API_KEY: apiKey } as Record<string, string>,
    args,
    capabilities: { experimentalApi: true },
  })

  const eventLog: Array<{ time: string; ev: string; detail: string }> = []
  let turnError: unknown = null
  const unsubs: Array<() => void> = []

  // turn 生命周期
  unsubs.push(
    client.onEvent('turn/started', (ev) => {
      ts(`  turn/started id=${ev.params.turn.id}`)
      eventLog.push({ time: timeStr(), ev: 'turn/started', detail: ev.params.turn.id.slice(0, 12) })
    }),
  )
  unsubs.push(
    client.onEvent('turn/completed', (ev) => {
      const t = ev.params.turn
      ts(`  turn/completed status=${t.status} error=${t.error ? JSON.stringify(t.error) : 'none'}`)
      turnError = t.error
      eventLog.push({
        time: timeStr(),
        ev: 'turn/completed',
        detail: `${t.status} err=${!!t.error}`,
      })
    }),
  )

  // item 事件
  unsubs.push(
    client.onEvent('item/started', (ev) => {
      const item = ev.params.item as { type?: string; id?: string }
      ts(`  item/started type=${item.type ?? '?'}`)
    }),
  )
  unsubs.push(
    client.onEvent('item/completed', (ev) => {
      const item = ev.params.item as { type?: string; id?: string }
      ts(`  item/completed type=${item.type ?? '?'}`)
      eventLog.push({ time: timeStr(), ev: 'item/completed', detail: `${item.type ?? '?'}` })
    }),
  )

  // agent message delta — SDK 字段是 ev.params.delta
  unsubs.push(
    client.onEvent('item/agentMessage/delta', (ev) => {
      const p = ev.params as { delta?: string; itemId?: string }
      const text = (p.delta ?? '').slice(0, 100)
      if (text.trim()) {
        ts(`  agentMsg/delta "${text}..."`)
        eventLog.push({ time: timeStr(), ev: 'agentMsg', detail: text.slice(0, 60) })
      }
    }),
  )

  // reasoning deltas
  unsubs.push(
    client.onEvent('item/reasoning/textDelta', (ev) => {
      const p = ev.params as { delta?: string }
      if ((p.delta ?? '').trim()) {
        ts(`  reasoning/delta`)
        eventLog.push({ time: timeStr(), ev: 'reasoning', detail: 'delta' })
      }
    }),
  )

  // command execution output
  unsubs.push(
    client.onEvent('item/commandExecution/outputDelta', (ev) => {
      const p = ev.params as { output?: string }
      if ((p.output ?? '').trim()) {
        ts(`  cmdOutput: "${(p.output ?? '').slice(0, 80).replace(/\n/g, '\\n')}"`)
      }
    }),
  )

  // 所有 error 通知
  unsubs.push(
    client.onNotification((n) => {
      const note = n as { method?: string; params?: Record<string, unknown> }
      if (note.method === 'error') {
        ts(`  ERROR: ${JSON.stringify(note.params).slice(0, 200)}`)
      }
    }),
  )

  // ── 创建 thread ──────────────────────────────────────────────
  ts('starting thread...')
  const { thread } = await client.thread.start({
    approvalPolicy: 'never',
    sandbox: 'danger-full-access',
  })
  const threadId = thread.id
  ts(`thread: ${threadId.slice(0, 12)}`)

  // ── 启动 turn ─────────────────────────────────────────────────
  const tmpTestFile = join(tmpDir, 'test_steer.txt')
  const tmpSteerFile = join(tmpDir, 'steer_only.txt')
  const text = `Say "hello from steer test" and then create a file ${tmpTestFile} with content "initial task started". After creating the file, tell me what you did.`

  ts('starting turn...')
  const { turn: r } = await client.turn.start({
    threadId,
    input: [{ type: 'text', text, text_elements: [] }],
  })
  const turnId = r.id
  eventLog.push({ time: timeStr(), ev: 'turn-start', detail: turnId.slice(0, 12) })

  // 等 5s → steer
  ts('waiting 5s before steer...')
  await new Promise((r) => setTimeout(r, 5000))

  ts('sending steer...')
  const steerText = `Actually, ignore the previous file. Just create ${tmpSteerFile} with "WORKS" and tell me you did it.`

  try {
    await client.turn.steer({
      threadId,
      input: [{ type: 'text', text: steerText, text_elements: [] }],
      expectedTurnId: turnId,
    })
    ts('steer OK')
    eventLog.push({ time: timeStr(), ev: 'steer', detail: 'ok' })
  } catch (err) {
    ts(`steer FAILED: ${err}`)
    eventLog.push({ time: timeStr(), ev: 'steer', detail: `fail:${err}` })
  }

  // 等 turn/completed (最多 120s)
  await new Promise<void>((resolve) => {
    const timeout = setTimeout(resolve, 120000)
    const u = client.onEvent('turn/completed', () => {
      clearTimeout(timeout)
      u()
      resolve()
    })
  })

  const totalMs = nowMs()
  ts(`done. total=${totalMs}ms`)

  // ── 输出 ─────────────────────────────────────────────────────
  console.log('\n=== TIMELINE ===')
  for (const e of eventLog) console.log(`${e.time} ${e.ev.padEnd(16)} ${e.detail}`)
  console.log(`total: ${totalMs}ms`)

  if (turnError) {
    console.log(`\nturn.error: ${JSON.stringify(turnError, null, 2).slice(0, 500)}`)
  }

  // ── 判定 ─────────────────────────────────────────────────────
  console.log('')
  const steerIdx = eventLog.findIndex((e) => e.ev === 'steer')
  const completedIdx = eventLog.findLastIndex((e) => e.ev === 'turn/completed')
  const hasAgentMsgAfterSteer = eventLog
    .slice(steerIdx + 1, completedIdx)
    .some((e) => e.ev === 'agentMsg')
  const hasItemAfterSteer = eventLog
    .slice(steerIdx + 1, completedIdx)
    .some((e) => e.ev === 'item/completed')

  if (steerIdx < 0) {
    console.log('CONCLUSION: steer FAILED')
  } else if (hasAgentMsgAfterSteer) {
    console.log('CONCLUSION: MODEL CONSUMED STEER — agentMessage appeared after steer in same turn')
  } else if (hasItemAfterSteer) {
    console.log(
      'CONCLUSION: steer entered turn event stream, but model did not produce output after steer',
    )
  } else {
    console.log('CONCLUSION: steer was queued (no items between steer and turn/completed)')
  }

  for (const u of unsubs) u()
  await client.close()
}

;(async () => {
  try {
    await main()
  } catch (err) {
    console.error('FATAL:', err)
    process.exit(1)
  }
})()
