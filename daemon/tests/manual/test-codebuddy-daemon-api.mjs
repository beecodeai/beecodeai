/**
 * CodeBuddy daemon API e2e 验证脚本
 *
 * 验证完整链路：daemon HTTP API → session-lifecycle → CodeBuddyRuntime → WebSocket 推流
 *
 * 用法（需要 daemon 在 http://127.0.0.1:9688 运行）：
 *   node tests/manual/test-codebuddy-daemon-api.mjs
 *
 * 环境变量（可选，默认使用 DeepSeek ds provider）：
 *   DAEMON_URL — daemon API 地址，默认 http://127.0.0.1:9688
 */

const DAEMON = process.env.DAEMON_URL || 'http://127.0.0.1:9688'
const PROVIDER_ID = 'ds'
const REPO_ID = 'beecodeai'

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
    throw new Error(`${method} failed: ${res.status} ${body.slice(0, 200)}`)
  }
  return res.json()
}

function log(msg) {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`)
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// ─── WebSocket 连接 ─────────────────────────────────────────────────────

function connectWS() {
  const ws = new WebSocket(`ws://127.0.0.1:9688/ws/stream`)
  return new Promise((resolve, reject) => {
    ws.onopen = () => {
      log('WebSocket 已连接')
      resolve(ws)
    }
    ws.onerror = (err) => reject(err)
  })
}

// ─── 测试流程 ────────────────────────────────────────────────────────────

async function main() {
  log('CodeBuddy daemon API e2e 验证')
  log(`daemon: ${DAEMON}`)
  log('')

  // 1. 创建 codebuddy agent
  log('=== Step 1: 创建 codebuddy agent ===')
  const agentId = `test-cb-e2e-${Date.now()}`
  log(`agent ID: ${agentId}`)

  // 先删旧的（如果存在）
  try {
    await api('agent/delete', { id: agentId })
  } catch {}
  await sleep(100)

  const agent = await api('agent/create', {
    id: agentId,
    display_name: 'CodeBuddy E2E Test',
    provider_id: PROVIDER_ID,
    runtime_type: 'codebuddy',
  })
  log(`agent created: ${agent.id}, runtime_type: ${agent.runtime_type}`)

  // 2. 创建 task（task/create 需要 author_id/author_type/author_task_id）
  log('\n=== Step 2: 创建 task ===')
  const taskInputId = `test-cb-task-${Date.now()}`
  const task = await api('task/create', {
    id: taskInputId,
    title: 'CodeBuddy E2E 验证任务',
    repo_id: REPO_ID,
    description: '自动测试 CodeBuddy Runtime',
    author_id: agentId,
    author_type: 'agent',
    author_task_id: taskInputId,
  })
  const taskId = task.id  // API 可能返回不同于 input 的 ID
  log(`task created: ${taskId}`)

  // 3. 启动 session（通过发送 comment 触发）
  log('\n=== Step 3: 触发 session 启动 ===')

  const ws = await connectWS()
  const events = []
  ws.onmessage = (event) => {
    const data = JSON.parse(event.data.toString())
    if (data.type === 'session-event') {
      events.push(data.event)
      const name = data.event.type || 'unknown'
      if (name !== 'status' && name !== 'heartbeat') {
        log(`  WS event: ${name}`)
      }
    }
  }

  // 发送 comment 触发 session 打开
  // comment/create 需要 author_id/author_type/author_task_id
  const commentRes = await api('comment/create', {
    task_id: taskId,
    author_id: agentId,
    author_type: 'agent',
    author_task_id: taskId,
    content: `[@${agentId}](mention://agent/${agentId}) echo hello from codebuddy e2e test`,
  })
  log(`comment id: ${commentRes.id}`)

  // 等待 session 事件
  await sleep(5000)

  // 4. 验证 session 创建
  log('\n=== Step 4: 验证 session ===')
  const sessions = await api('session/list', {
    task_id: taskId,
    limit: 1,
  })
  const session = sessions?.[0]
  if (!session) {
    log('⚠️ 未找到 session（可能需要等待更长）')
  } else {
    log(`session: ${session.id}`)
    log(`runtime_type: ${session.runtime_type}`)
    log(`status: ${session.status}`)
    log(`runtime_session_id: ${session.runtime_session_id || '(none)'}`)

    // 5. 测试 session/getMessages
    if (session.runtime_session_id) {
      log('\n=== Step 5: 测试 session/getMessages ===')
      try {
        const msgRes = await api('session/getMessages', {
          session_id: session.id,
        })
        log(`getMessages: ${msgRes.messages?.length || 0} 条消息`)
        if (msgRes.messages?.length > 0) {
          for (const m of msgRes.messages.slice(0, 3)) {
            log(`  ${m.type}/${m.subtype || '-'}`)
          }
          log('✅ history 验证通过')
        } else {
          log('⚠️ 无历史消息（首次 turn 可能未完成）')
        }
      } catch (e) {
        log(`⚠️ getMessages 失败: ${e.message}`)
      }
    }
  }

  // 6. 验证 WebSocket 事件
  log('\n=== Step 6: WebSocket 事件汇总 ===')
  const eventTypes = [...new Set(events.map((e) => e.type))]
  log(`收到 ${events.length} 个事件，类型: ${eventTypes.join(', ')}`)

  // 验证关键事件
  const hasSessionCreated = events.some((e) => e.type === 'session-created')
  const hasAgentMessage = events.some(
    (e) => e.type === 'message' && e.message?.type === 'assistant',
  )
  log(`session-created: ${hasSessionCreated ? '✅' : '❌'}`)
  log(`assistant 消息: ${hasAgentMessage ? '✅' : '⚠️ (可能需要更长等待)'}`)

  // 7. 清理
  log('\n=== Step 7: 清理 ===')

  // 关闭 session
  if (session) {
    try {
      await api('session/close', { session_id: session.id })
      log('session closed')
    } catch {}
  }

  ws.close()
  log('WebSocket closed')

  // 删除 task 和 agent
  try {
    await api('task/close', { id: taskId })
  } catch {}
  try {
    await api('agent/delete', { id: agentId })
  } catch {}
  log('test resources cleaned')

  // 8. 总结
  log('\n=== 结果 ===')
  if (hasSessionCreated && hasAgentMessage) {
    log('✅ CodeBuddy daemon API e2e 验证通过')
  } else if (hasSessionCreated) {
    log('⚠️ Session 已创建但未收到 assistant 消息（可能需要更长时间等待）')
  } else {
    log('❌ Session 创建失败 — daemon 链路有问题')
  }
}

main().catch((err) => {
  console.error('FATAL:', err)
  process.exit(1)
})
