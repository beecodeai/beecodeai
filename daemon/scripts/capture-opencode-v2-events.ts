/**
 * OpenCode V2 事件捕获脚本 — 确认 data.finish 字面值
 *
 * 用法:
 *   DEEPSEEK_API_KEY=sk-xxx npx tsx scripts/capture-opencode-v2-events.ts
 *
 * 与 daemon 一致的方式启动 opencode server（OPENCODE_CONFIG_DIR + OPENCODE_CONFIG_CONTENT），
 * 用 @opencode-ai/sdk/v2 创建 session、发 prompt、捕获 events stream。
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

// ─── 配置 ────────────────────────────────────────────────────

const PROVIDER_ID = 'capture-ds'
const AGENT_NAME = 'beecodeai-capture-ds'
const MODEL_ID = 'deepseek-v4-pro[1m]'

const DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY
if (!DEEPSEEK_API_KEY) {
  console.error('❌ DEEPSEEK_API_KEY environment variable is required')
  process.exit(1)
}

const PROMPT_TEXT =
  'List all files in the current directory and briefly explain what each file is for.'

// ─── 主流程 ──────────────────────────────────────────────────

async function main() {
  console.log('🔍 OpenCode V2 Event Capture\n')

  // 1. 创建临时 config 目录
  const configDir = mkdtempSync(join(tmpdir(), 'opencode-capture-'))
  console.log(`   Config dir: ${configDir}`)

  // 写 opencode.json（V2 格式，与 daemon buildV2Config 一致）
  const providerEnv: Record<string, unknown> = {
    npm: '@ai-sdk/anthropic',
    options: {
      apiKey: DEEPSEEK_API_KEY,
      baseURL: 'https://api.deepseek.com/anthropic',
    },
    models: {
      [MODEL_ID]: { id: MODEL_ID, name: MODEL_ID },
    },
  }

  const opencodeJson = {
    provider: { [PROVIDER_ID]: providerEnv },
    agent: {
      [AGENT_NAME]: {
        model: `${PROVIDER_ID}/${MODEL_ID}`,
      },
    },
  }
  writeFileSync(join(configDir, 'opencode.json'), JSON.stringify(opencodeJson, null, 2))

  // V1 兼容格式（OPENCODE_CONFIG_CONTENT）
  const configContentV1 = JSON.stringify({ provider: { [PROVIDER_ID]: providerEnv } })

  // 2. 启动 opencode server（与 daemon createPerSessionServer 一致）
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
        OPENCODE_CONFIG_CONTENT: configContentV1,
      },
    },
  )

  // 从 stdout 解析 server URL（与 daemon parseListeningUrl 一致）
  let serverUrl: string | null = null
  const rl = createInterface({ input: serverProc.stdout! })
  rl.on('line', (line: string) => {
    const m = line.match(/server listening on (https?:\/\/\S+)/)
    if (m) serverUrl = m[1]
  })

  // 收集 stderr
  const stderrChunks: string[] = []
  serverProc.stderr?.on('data', (d: Buffer) => stderrChunks.push(d.toString()))

  // 等待 server 就绪
  const startTime = Date.now()
  while (!serverUrl && Date.now() - startTime < 30_000) {
    await new Promise((r) => setTimeout(r, 200))
  }

  if (!serverUrl) {
    console.error('❌ Server failed to start (no listening URL)')
    console.error('stderr:', stderrChunks.join('').slice(0, 1000))
    serverProc.kill('SIGTERM')
    rmSync(configDir, { recursive: true, force: true })
    process.exit(1)
  }
  console.log(`   Server URL: ${serverUrl}`)

  try {
    // 3. 创建 V2 client + session
    const { createOpencodeClient } = await import('@opencode-ai/sdk/v2/client')
    const client = createOpencodeClient({ baseUrl: serverUrl })

    console.log('   Creating session...')
    const sessionRes = await client.v2.session.create({
      agent: AGENT_NAME,
      model: { id: MODEL_ID, providerID: PROVIDER_ID },
      location: { directory: process.cwd() },
    })
    const sessionID = sessionRes.data!.data!.id
    console.log(`   Session: ${sessionID}`)

    // 4. 启动 events stream
    console.log('   Starting events stream...')
    const eventsRes = await client.v2.session.events({ sessionID })
    const stream = eventsRes.stream as AsyncGenerator<unknown>

    // 5. 发 prompt
    console.log('   Sending prompt...')
    const promptPromise = client.v2.session.prompt({
      sessionID,
      prompt: { text: PROMPT_TEXT },
      delivery: 'queue',
      resume: true,
    })

    // 6. 收集事件
    const stepEvents: Array<{
      type: string
      finish?: string
      error?: string
      dataKeys: string[]
      dataSample?: string
    }> = []
    const toolEvents: string[] = []
    let eventCount = 0
    const startCollect = Date.now()
    const TIMEOUT_MS = 120_000

    console.log('   Collecting events (max 120s)...\n')
    for await (const raw of stream) {
      eventCount++
      const obj = raw as Record<string, unknown>
      const type = (obj.type as string) || 'unknown'

      // step 事件 — 核心目标
      if (type.includes('step')) {
        let dataObj: Record<string, unknown> | undefined
        if (typeof obj.data === 'string') {
          try { dataObj = JSON.parse(obj.data as string) } catch { /* ignore */ }
        } else if (typeof obj.data === 'object') {
          dataObj = obj.data as Record<string, unknown>
        }

        const finish = dataObj?.finish as string | undefined
        const err = dataObj?.error as Record<string, unknown> | undefined
        const dataKeys = dataObj ? Object.keys(dataObj) : []
        const dataSample = dataObj ? JSON.stringify(dataObj).slice(0, 200) : undefined

        const entry = { type, finish, error: err?.message as string | undefined, dataKeys, dataSample }
        stepEvents.push(entry)
        console.log(`   [${type}] finish=${finish ?? '<N/A>'} keys=[${dataKeys.join(',')}]`)
      } else if (type.includes('tool')) {
        toolEvents.push(type)
        console.log(`   [${type}]`)
      } else if (type === 'session.next.text.ended') {
        console.log(`   [text.ended]`)
      } else if (type === 'session.next.reasoning.ended') {
        console.log(`   [reasoning.ended]`)
      } else if (type === 'session.next.prompted') {
        console.log(`   [prompted]`)
      }

      // 超时保护
      if (Date.now() - startCollect > TIMEOUT_MS) {
        console.log('   ⏰ Timeout reached')
        break
      }
    }

    // 等待 prompt 完成
    try { await promptPromise } catch { /* ignore */ }

    // 7. 输出摘要
    console.log(`\n${'='.repeat(60)}`)
    console.log(`📊 Summary:`)
    console.log(`   Total events: ${eventCount}`)
    console.log(`   Step events: ${stepEvents.length}`)
    console.log(`   Tool events: ${toolEvents.length}`)

    console.log(`\n📋 Step events detail:`)
    for (const s of stepEvents) {
      console.log(`   ${s.type.padEnd(32)} finish=${s.finish ?? '<N/A>'}`)
      if (s.dataSample) console.log(`     data: ${s.dataSample}`)
    }

    const stepEndedEvents = stepEvents.filter((s) => s.type === 'session.next.step.ended')
    if (stepEndedEvents.length > 0) {
      const finishes = [...new Set(stepEndedEvents.map((s) => s.finish))]
      console.log(`\n✅ 结论:`)
      console.log(`   step.ended 事件数: ${stepEndedEvents.length}`)
      console.log(`   finish 字面值: ${JSON.stringify(finishes)}`)
      for (const s of stepEndedEvents) {
        console.log(`     - finish="${s.finish}" keys=[${s.dataKeys.join(',')}]`)
      }
      if (stepEndedEvents.length > 1) {
        console.log(`   ⚠️  多步 turn 确认！每步都产生 step.ended`)
      }
    }

    // 清理 session
    try { await client.v2.session.delete({ sessionID }) } catch { /* ignore */ }
  } finally {
    serverProc.kill('SIGTERM')
    setTimeout(() => { try { serverProc.kill('SIGKILL') } catch { /* */ } }, 3000)
    rmSync(configDir, { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error('Fatal:', err)
  process.exit(1)
})
