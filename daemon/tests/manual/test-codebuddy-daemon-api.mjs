/**
 * CodeBuddy daemon API e2e 验证脚本
 *
 * 验证完整链路：daemon HTTP API → session-lifecycle → CodeBuddyRuntime → WebSocket 推流
 *
 * 前置：本地 dev daemon 运行在 http://127.0.0.1:9628，已有 codebuddy provider
 *
 * 用法：
 *   DAEMON_URL=http://127.0.0.1:9628 node tests/manual/test-codebuddy-daemon-api.mjs
 */

const DAEMON = process.env.DAEMON_URL || 'http://127.0.0.1:9628'
const WS_URL = DAEMON.replace(/^http/, 'ws') + '/ws/stream'
const PROVIDER_ID = process.env.PROVIDER_ID || 'cb-e2e'
const REPO_ID = process.env.REPO_ID || 'cb-e2e-repo'

// ─── helpers ─────────────────────────────────────────────────────────────

async function api(method, params = {}) {
  const url = `${DAEMON}/api/${method}`
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  })
  if (!res.ok) {
    const body = await res.text()
    throw new Error(`${method} failed: ${res.status} ${body.slice(0, 300)}`)
  }
  return res.json()
}

function log(msg) {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`)
}

function fail(msg) {
  console.error(`❌ ${msg}`)
  process.exit(1)
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// ─── WebSocket ───────────────────────────────────────────────────────────

function wsSend(ws, msg) {
  ws.send(JSON.stringify(msg))
}

function uuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16)
  })
}

async function connectAndSubscribe() {
  const ws = new WebSocket(WS_URL)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve)
    ws.addEventListener('error', reject)
    setTimeout(() => reject(new Error('WS connect timeout')), 5000)
  })
  log('WS connected')

  const events = []
  ws.addEventListener('message', (event) => {
    try {
      const data = JSON.parse(event.data.toString())
      if (data.type === 'session-event') {
        const ev = data.event
        events.push(ev)
        if (ev.type === 'SDKMessage') {
        const msg = ev.data
        if (msg) {
          const mt = (msg.type || '?') + (msg.subtype ? '/' + msg.subtype : '')
          if (mt !== 'system/status' && mt !== '?/undefined') {
            log(`  WS SDKMessage: ${mt}`)
          }
        }
      }
      }
      if (data.type === 'task-event') {
        events.push({ type: 'task-event', event: data.event })
      }
    } catch {}
  })

  return { ws, events }
}

// ─── main ────────────────────────────────────────────────────────────────

async function main() {
  log('CodeBuddy daemon API e2e')
  log(`daemon: ${DAEMON}  ws: ${WS_URL}`)
  log('')

  // 1. 确保 ds provider 存在
  log('=== Step 1: 验证 provider ===')
  const providers = await api('model-provider/list', {})
  const provider = providers.find((p) => p.id === PROVIDER_ID)
  if (!provider) fail(`Provider "${PROVIDER_ID}" 不存在`)
  log(`provider: ${provider.id}`)

  // 2. 创建 codebuddy agent
  log('\n=== Step 2: 创建 codebuddy agent ===')
  const agentId = `cb-daemon-e2e-${Date.now()}`
  const agent = await api('agent/create', {
    id: agentId,
    display_name: 'CB E2E',
    provider_id: PROVIDER_ID,
    runtime_type: 'codebuddy',
  })
  if (agent.runtime_type !== 'codebuddy') fail('runtime_type mismatch')
  log(`agent: ${agent.id} rt=${agent.runtime_type}`)

  // 3. 创建 task
  log('\n=== Step 3: 创建 task ===')
  const taskInputId = `cb-e2e-${Date.now()}`
  const task = await api('task/create', {
    id: taskInputId,
    title: 'CB E2E Test',
    repo_id: REPO_ID,
    author_id: 'boss',
    author_type: 'human',
  })
  const taskId = task.id
  log(`task: ${taskId}`)

  // 4. 将 agent 添加到 task
  log('\n=== Step 4: 绑定 agent 到 task ===')
  await api('task/updateAgents', {
    id: taskId,
    add: [agentId],
    author_id: 'boss',
    author_type: 'human',
  })
  log('agent added to task')

  // 5. WS 订阅
  log('\n=== Step 5: WS 订阅 ===')
  const { ws, events } = await connectAndSubscribe()
  wsSend(ws, { type: 'subscribe-task', requestId: uuid(), taskId })

  // 6. 发 comment 触发 session
  log('\n=== Step 6: 触发 session ===')
  await api('comment/create', {
    task_id: taskId,
    author_id: agentId,
    author_type: 'agent',
    author_task_id: taskId,
    content: `[@${agentId}](mention://agent/${agentId}) echo codebuddy_daemon_e2e_passed`,
  })
  log('comment sent, waiting for session...')

  // 7. 等待 session 创建 + turn 完成
  log('\n=== Step 7: 等待 session 和 turn 完成 ===')
  let sessionId = null
  for (let i = 0; i < 30; i++) {
    await sleep(2000)

    // 查 session
    const sessions = await api('session/list', { task_id: taskId, limit: 1 })
    if (sessions.length > 0 && !sessionId) {
      sessionId = sessions[0].id
      log(
        `session created: ${sessionId} status=${sessions[0].status} rt=${sessions[0].runtime_type}`,
      )
      // 订阅 per-session 事件
      wsSend(ws, { type: 'subscribe', requestId: uuid(), sessionId })
    }

    // Check if turn completed (assistant or result in events)
    const hasAssistant = events.some(
      (e) => e.type === 'SDKMessage' && e.data?.type === 'assistant',
    )
    if (hasAssistant) {
      log(`got assistant after ${(i + 1) * 2}s`)
    }
    // 必须等 result 才算 turn 完成
    const turnDone = events.some(
      (e) => e.type === 'SDKMessage' && e.data?.type === 'result',
    )
    if (turnDone) {
      log(`turn completed after ${(i + 1) * 2}s`)
      break
    }
    if (i % 5 === 4) log(`  waiting... (${(i + 1) * 2}s)`)
  }

  if (!sessionId) fail('Session 未创建')

  // 8. 验证 WS 收到 assistant/result
  log('\n=== Step 8: 验证 WS 消息 ===')
  const sdkMessages = events.filter((e) => e.type === 'SDKMessage')
  log(`收到 ${sdkMessages.length} 条 SDKMessage`)
  const hasAssistant = sdkMessages.some((e) => e.data?.type === 'assistant')
  const hasResult = sdkMessages.some((e) => e.data?.type === 'result')
  log(`assistant: ${hasAssistant ? '✅' : '❌'}  result: ${hasResult ? '✅' : '❌'}`)
  if (!hasAssistant || !hasResult) fail('WS 未收到 assistant/result')

  // 9. 验证 session/getMessages 历史非空
  log('\n=== Step 9: 验证 history ===')
  const msgRes = await api('session/getMessages', { session_id: sessionId })
  if (!msgRes.messages || msgRes.messages.length === 0) {
    fail('getMessages 返回空 — history 端到端失败')
  }
  log(`getMessages: ${msgRes.messages.length} 条`)
  const histAssistant = msgRes.messages.some((m) => m.type === 'assistant')
  const histResult = msgRes.messages.some((m) => m.type === 'result')
  log(`history assistant: ${histAssistant ? '✅' : '❌'}  result: ${histResult ? '✅' : '❌'}`)
  if (!histAssistant || !histResult) fail('history 缺少 assistant/result')

  // 10. 清理
  log('\n=== Step 10: 清理 ===')
  await api('session/close', { id: sessionId })
  log('session closed')
  ws.close()

  await api('task/close', { id: taskId, author_id: 'boss', author_type: 'human' })
  await api('agent/delete', { id: agentId })
  log('resources cleaned')

  log('\n✅ CodeBuddy daemon API e2e 验证通过')
}

main().catch((err) => {
  console.error('FATAL:', err.message)
  process.exit(1)
})
