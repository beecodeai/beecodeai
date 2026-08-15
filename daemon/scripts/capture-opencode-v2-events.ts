/**
 * OpenCode V2 事件捕获 + Mid-turn Steering 验证脚本
 *
 * 用法:
 *   设置 ACCEPTANCE_ANTHROPIC_* 环境变量（.env.acceptance），然后：
 *   npx tsx scripts/capture-opencode-v2-events.ts
 *
 * 验证：
 *   1. session.next.step.ended.data.finish 字面值（tool-calls / stop / ...）
 *   2. mid-turn 第二条 prompt 的 delivery='steer'（非 'queue'）
 *   3. 完整事件序列输出到 tmp/opencode-v2-events.json
 *   4. server PID + 清理结果记录
 */

import { type ChildProcess, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { loadAcceptanceEnv } from './shared/env'

// ─── 配置 ────────────────────────────────────────────────────

const { anthropic } = loadAcceptanceEnv()
const API_KEY = anthropic.env.ANTHROPIC_AUTH_TOKEN
const BASE_URL = anthropic.env.ANTHROPIC_BASE_URL
const MODEL_ID = anthropic.env.ANTHROPIC_MODEL || 'deepseek-v4-pro[1m]'

if (!API_KEY) {
  console.error('❌ ACCEPTANCE_ANTHROPIC_API_KEY environment variable is required')
  console.error('   Usage: Set ACCEPTANCE_ANTHROPIC_API_KEY in .env.acceptance, then:')
  console.error('   npx tsx scripts/capture-opencode-v2-events.ts')
  process.exit(1)
}

const PROVIDER_ID = 'capture-ds'
const AGENT_NAME = 'beecodeai-capture-ds'

// ─── 工具 ────────────────────────────────────────────────────

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms))
}

// ─── 主流程 ──────────────────────────────────────────────────

async function main() {
  const runId = `capture-${Date.now()}`
  const results: Record<string, unknown> = {
    runId,
    startTime: new Date().toISOString(),
    provider: PROVIDER_ID,
    model: MODEL_ID,
  }

  console.log(`🔍 OpenCode V2 Event Capture (${runId})\n`)

  // 1. 创建临时 config 目录
  const configDir = mkdtempSync(join(tmpdir(), 'opencode-capture-'))
  const providerEnv = {
    npm: '@ai-sdk/anthropic',
    options: { apiKey: API_KEY, baseURL: BASE_URL },
    models: { [MODEL_ID]: { id: MODEL_ID, name: MODEL_ID } },
  }
  const opencodeJson = {
    provider: { [PROVIDER_ID]: providerEnv },
    agent: { [AGENT_NAME]: { model: `${PROVIDER_ID}/${MODEL_ID}` } },
  }
  writeFileSync(join(configDir, 'opencode.json'), JSON.stringify(opencodeJson, null, 2))

  // 2. 启动 opencode server
  console.log('   Starting opencode serve...')
  const serverProc: ChildProcess = spawn(
    'opencode',
    ['serve', '--hostname=127.0.0.1', '--port=0'],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        HOME: process.env.HOME,
        OPENCODE_CONFIG_DIR: configDir,
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { [PROVIDER_ID]: providerEnv } }),
      },
    },
  )
  const serverPid = serverProc.pid
  results.serverPid = serverPid

  // 从 stdout 解析 server URL
  let serverUrl: string | null = null
  const rl = createInterface({ input: serverProc.stdout! })
  rl.on('line', (line: string) => {
    const m = line.match(/server listening on (https?:\/\/\S+)/)
    if (m) serverUrl = m[1]
  })

  // 收集 stderr 用于诊断
  const stderrChunks: string[] = []
  serverProc.stderr?.on('data', (d: Buffer) => stderrChunks.push(d.toString()))

  // 等待 server 就绪
  const t0 = Date.now()
  while (!serverUrl && Date.now() - t0 < 30_000) {
    await sleep(200)
  }

  if (!serverUrl) {
    console.error('❌ Server failed to start')
    serverProc.kill('SIGTERM')
    rmSync(configDir, { recursive: true, force: true })
    process.exit(1)
  }
  console.log(`   Server: ${serverUrl} (PID=${serverPid})`)
  results.serverUrl = serverUrl

  // 记录清理状态
  let cleanupDone = false
  const cleanup = () => {
    if (cleanupDone) return
    cleanupDone = true
    results.cleanupTime = new Date().toISOString()
    try {
      serverProc.kill('SIGTERM')
    } catch {
      /* */
    }
    setTimeout(() => {
      try {
        serverProc.kill('SIGKILL')
      } catch {
        /* */
      }
    }, 3000)
    try {
      rmSync(configDir, { recursive: true, force: true })
    } catch {
      /* */
    }
    results.configCleaned = true
  }

  try {
    // 3. 创建 V2 client + session
    const { createOpencodeClient } = await import('@opencode-ai/sdk/v2/client')
    const client = createOpencodeClient({ baseUrl: serverUrl })

    const sessionRes = await client.v2.session.create({
      agent: AGENT_NAME,
      model: { id: MODEL_ID, providerID: PROVIDER_ID },
      location: { directory: process.cwd() },
    })
    const sessionID = sessionRes.data!.data!.id
    console.log(`   Session: ${sessionID}`)
    results.sessionId = sessionID

    // 4. 收集事件的数组
    const rawEvents: Array<{ type: string; data: unknown }> = []
    const stepEndedEvents: Array<{ finish: string; idx: number }> = []
    const promptedEvents: Array<{ delivery: string; idx: number }> = []

    // 5. 启动事件流 + 发第一条 prompt（多工具 prompt）
    console.log('   Starting event stream + sending prompt #1 (queue)...')

    const eventsRes = await client.v2.session.events({ sessionID })
    const stream = eventsRes.stream as AsyncGenerator<unknown>

    // 发 prompt #1: 需要工具调用的任务
    const prompt1Promise = client.v2.session.prompt({
      sessionID,
      prompt: { text: 'List the files in the current directory and read the first one.' },
      delivery: 'queue',
      resume: true,
    })

    // 消费事件直到看到第一个终步 step.ended
    let turn1Done = false
    let eventIdx = 0
    const T1_DEADLINE = Date.now() + 90_000

    for await (const raw of stream) {
      if (Date.now() > T1_DEADLINE) break

      const obj = raw as Record<string, unknown>
      const type = (obj.type as string) || 'unknown'
      let dataObj: Record<string, unknown> | undefined
      if (typeof obj.data === 'string') {
        try {
          dataObj = JSON.parse(obj.data as string)
        } catch {
          /* */
        }
      } else if (typeof obj.data === 'object') {
        dataObj = obj.data as Record<string, unknown>
      }

      rawEvents.push({ type, data: dataObj ?? obj.data })

      if (type === 'session.next.step.ended') {
        const finish = dataObj?.finish as string | undefined
        stepEndedEvents.push({ finish: finish ?? '<missing>', idx: eventIdx })
        if (finish !== 'tool-calls') {
          turn1Done = true
          break // 终步到达，退出第一轮事件消费
        }
      }
      if (type === 'session.next.prompted') {
        promptedEvents.push({ delivery: (dataObj?.delivery as string) ?? '?', idx: eventIdx })
      }

      eventIdx++
    }

    await prompt1Promise.catch(() => {
      // The event stream below remains the authoritative diagnostic result.
    })
    results.turn1 = { stepEndedEvents, promptedEvents, eventCount: eventIdx + 1 }

    if (!turn1Done) {
      console.log('   ⚠️ Turn 1 did not reach terminal step within timeout')
    } else {
      console.log(`   ✅ Turn 1 complete: ${stepEndedEvents.length} step(s)`)
      for (const s of stepEndedEvents) {
        console.log(`      finish="${s.finish}"`)
      }
    }

    // 6. 发 mid-turn prompt #2（验证 delivery:'steer'）
    console.log('   Sending prompt #2 (steer)...')
    const prompt2Promise = client.v2.session.prompt({
      sessionID,
      prompt: { text: 'Actually just list the files, do not read any.' },
      delivery: 'steer',
      resume: true,
    })

    // 消费事件直到下一个终步
    const T2_DEADLINE = Date.now() + 90_000
    for await (const raw of stream) {
      if (Date.now() > T2_DEADLINE) break

      const obj = raw as Record<string, unknown>
      const type = (obj.type as string) || 'unknown'
      let dataObj: Record<string, unknown> | undefined
      if (typeof obj.data === 'string') {
        try {
          dataObj = JSON.parse(obj.data as string)
        } catch {
          /* */
        }
      } else if (typeof obj.data === 'object') {
        dataObj = obj.data as Record<string, unknown>
      }

      rawEvents.push({ type, data: dataObj ?? obj.data })

      if (type === 'session.next.step.ended') {
        const finish = dataObj?.finish as string | undefined
        stepEndedEvents.push({ finish: finish ?? '<missing>', idx: eventIdx })
        if (finish !== 'tool-calls') {
          break
        }
      }
      if (type === 'session.next.prompted') {
        promptedEvents.push({ delivery: (dataObj?.delivery as string) ?? '?', idx: eventIdx })
      }

      eventIdx++
    }

    await prompt2Promise.catch(() => {
      // The event stream below remains the authoritative diagnostic result.
    })
    results.turn2 = {
      stepEndedEvents: stepEndedEvents.slice(
        results.turn1
          ? ((results.turn1 as Record<string, unknown>).stepEndedEvents?.length ?? 0)
          : 0,
      ),
      promptedEvents: promptedEvents.slice(
        results.turn1
          ? ((results.turn1 as Record<string, unknown>).promptedEvents?.length ?? 0)
          : 0,
      ),
    }
    results.totalEvents = eventIdx + 1

    // 7. 摘要
    console.log(`\n${'='.repeat(60)}`)
    console.log('📊 Results:')
    console.log(`   Total events: ${results.totalEvents}`)
    console.log(`   Step.ended events: ${stepEndedEvents.length}`)
    for (const s of stepEndedEvents) {
      console.log(`     finish="${s.finish}"`)
    }
    console.log(`   Prompted events: ${promptedEvents.length}`)
    for (const p of promptedEvents) {
      const steerOk = p.delivery === 'steer'
      console.log(`     delivery="${p.delivery}" ${steerOk ? '✅' : '❌ NOT STEER'}`)
    }

    // 推导结论
    const finishes = [...new Set(stepEndedEvents.map((s) => s.finish))]
    const steerReceived = promptedEvents.some((p) => p.delivery === 'steer')
    results.conclusion = {
      finishValues: finishes,
      steerReceived,
      midTurnSteeringWorks: steerReceived,
    }

    console.log(`\n   finish 字面值: ${JSON.stringify(finishes)}`)
    console.log(`   steer 验证: ${steerReceived ? '✅ mid-turn steering 生效' : '❌ 失败'}`)

    // 清理 session
    try {
      await client.v2.session.delete({ sessionID })
    } catch {
      /* */
    }

    // 落盘完整报告
    const outDir = join(process.cwd(), 'tmp')
    try {
      mkdirSync(outDir, { recursive: true })
    } catch {
      /* */
    }
    const reportPath = join(outDir, `opencode-v2-events-${runId}.json`)
    results.endTime = new Date().toISOString()
    // 完整事件序列写入报告
    results.rawEvents = rawEvents.slice(0, 500) // 限制 500 条防过大
    writeFileSync(reportPath, JSON.stringify(results, null, 2))
    console.log(`\n📄 Full report: ${reportPath}`)
  } finally {
    cleanup()
  }
}

main().catch((err) => {
  console.error('Fatal:', err)
  process.exit(1)
})
