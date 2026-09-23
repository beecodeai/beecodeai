#!/usr/bin/env node
/**
 * CodeBuddy daemon API e2e 验证脚本
 *
 * 验证完整链路：daemon HTTP API → session-lifecycle → CodeBuddyRuntime → WebSocket 推流
 *
 * 安全前置：只连本机 dev daemon（缺省读 <repo>/data/daemon.runtime.json 的随机端口，或显式 DAEMON_URL），并拒绝生产 env/db path。
 * 若 provider 不存在，可通过环境变量创建：
 *   CODEBUDDY_API_KEY=... CODEBUDDY_BASE_URL=... CODEBUDDY_MODEL=... node tests/manual/test-codebuddy-daemon-api.mjs
 */

import { pathToFileURL } from 'node:url'
import {
  assertSafeDaemonStatus,
  buildConfig,
  buildTriggerCommentParams,
  connectAndSubscribeTask,
  createApiClient,
  ensureLocalWorkdir,
  fail,
  findLatestSession,
  hasInterruptedResult,
  hasSdkMessage,
  log,
  providerConfigFromProcess,
  sleep,
  uuid,
  wsSend,
} from './codebuddy-daemon-api-lib.mjs'

const config = buildConfig()
const { daemonUrl: DAEMON, wsUrl: WS_URL, providerName: PROVIDER_NAME, runId: RUN_ID } = config
const { api, getStatus } = createApiClient(DAEMON)

const state = {
  ws: null,
  repoId: null,
  taskId: null,
  agentId: null,
  sessionId: null,
}

async function ensureProvider() {
  const { items: providers } = await api('modelProvider/list')
  const provider = providers.find((p) => p.name === PROVIDER_NAME)
  if (provider) {
    log(`provider: ${provider.id} (existing)`)
    return provider
  }

  const providerConfig = providerConfigFromProcess()
  if (!providerConfig.apiKey || !providerConfig.openaiUrl) {
    fail(`Provider "${PROVIDER_NAME}" 不存在，且未提供完整的 CodeBuddy API 配置`)
  }
  const created = await api('modelProvider/create', {
    name: PROVIDER_NAME,
    ...providerConfig,
    anthropicUrl: null,
    isSupportResponsesApi: false,
  })
  log(`provider: ${created.id} created`)
  return created
}

async function waitForSessionAndSubscribe(ws, agentId, taskId) {
  for (let i = 0; i < 60; i++) {
    await sleep(1000)
    const sessions = await api('session/list', { taskId: taskId })
    const session = findLatestSession(sessions, agentId)
    if (session) {
      log(`session created: ${session.id} status=${session.status}`)
      wsSend(ws, { type: 'subscribe', requestId: uuid(), sessionId: session.id })
      return session.id
    }
    if (i % 10 === 9) log(`  waiting session... (${i + 1}s)`)
  }
  fail('Session 未创建')
}

async function waitForTurnDone(events, fromIndex, label) {
  for (let i = 0; i < 120; i++) {
    await sleep(1000)
    if (hasSdkMessage(events, 'assistant', fromIndex)) log(`${label}: got assistant`)
    if (hasSdkMessage(events, 'result', fromIndex)) {
      log(`${label}: got result after ${i + 1}s`)
      return
    }
    if (i % 15 === 14) log(`  ${label}: waiting result... (${i + 1}s)`)
  }
  fail(`${label}: WS 未收到 result`)
}

async function waitForInterrupt(events, fromIndex) {
  for (let i = 0; i < 60; i++) {
    await sleep(1000)
    if (hasInterruptedResult(events, fromIndex)) {
      log(`interrupt result received after ${i + 1}s`)
      return
    }
  }
  fail("session/interrupt 未收到 terminal_reason:'aborted_streaming'")
}

async function waitForTurnRunning(sessionId) {
  for (let i = 0; i < 45; i++) {
    await sleep(1000)
    const session = await api('session/get', { sessionId })
    if (session.status === 'turn-running') return
  }
  fail('interrupt 前未观察到 turn-running')
}

async function cleanup() {
  log('\n=== Cleanup ===')
  if (state.sessionId) {
    try {
      await api('session/close', { id: state.sessionId })
      log('session closed')
    } catch (err) {
      log(`session cleanup skipped: ${err.message}`)
    }
  }
  if (state.taskId) {
    try {
      await api('task/close', { id: state.taskId, authorId: 613681, authorType: 'human' })
      log('task closed')
    } catch (err) {
      log(`task cleanup skipped: ${err.message}`)
    }
  }
  if (state.agentId) {
    try {
      await api('agent/delete', { id: state.agentId })
      log('agent deleted')
    } catch (err) {
      log(`agent cleanup skipped: ${err.message}`)
    }
  }
  if (state.repoId) {
    try {
      await api('repo/delete', { id: state.repoId })
      log('repo deleted')
    } catch (err) {
      log(`repo cleanup skipped: ${err.message}`)
    }
  }
  state.ws?.close()
}

async function main() {
  log('CodeBuddy daemon API e2e')
  log(`daemon: ${DAEMON}  ws: ${WS_URL}`)

  log('\n=== Step 0: 安全检查 ===')
  const status = await getStatus()
  assertSafeDaemonStatus(status)
  log(`daemon env=${status.env} activeQueries=${status.activeQueries}`)

  log('\n=== Step 1: provider ===')
  const provider = await ensureProvider()

  log('\n=== Step 2: repo / agent / task ===')
  const workdir = await ensureLocalWorkdir(RUN_ID)
  state.repoId = `${RUN_ID}-repo`
  state.agentId = `${RUN_ID}-agent`

  await api('repo/create', {
    id: state.repoId,
    repoType: 'local_path',
    localPath: workdir,
    description: 'CodeBuddy daemon API e2e isolated local repo',
  })
  log(`repo: ${state.repoId} localPath=${workdir}`)

  const agent = await api('agent/create', {
    id: state.agentId,
    displayName: 'CB E2E',
    providerId: provider.id,
    runtimeType: 'codebuddy',
    builtinModel: '',
    modelId: provider.models[0]?.id ?? null,
    modelApi: 'openai.chat',
    reasoningEffort: null,
  })
  if (agent.runtimeType !== 'codebuddy') fail('runtimeType mismatch')
  log(`agent: ${agent.id} rt=${agent.runtimeType}`)

  const task = await api('task/create', {
    title: '[e2e] Reply text only',
    description:
      'E2E harness. Do not inspect files, do not run tools, do not modify files. When mentioned by human, reply with exactly codebuddy_daemon_e2e_passed and finish.',
    repoId: state.repoId,
    authorId: 613681,
    authorType: 'human',
  })
  state.taskId = task.id
  log(`task: ${state.taskId}`)

  await api('comment/create', {
    taskId: state.taskId,
    content: '',
    agentChanges: [{ action: 'assign_agent', agentId: state.agentId }],
    authorId: 613681,
    authorType: 'human',
  })
  log('agent added to task')

  log('\n=== Step 3: WS subscribe ===')
  const { ws, events } = await connectAndSubscribeTask(WS_URL, state.taskId)
  state.ws = ws

  log('\n=== Step 4: comment 触发首轮 ===')
  const firstTurnStart = events.length
  await api(
    'comment/create',
    buildTriggerCommentParams({
      taskId: state.taskId,
      agentId: state.agentId,
      content:
        'Do not inspect files or use tools. Reply with exactly codebuddy_daemon_e2e_passed and finish.',
    }),
  )
  log('human comment sent')

  state.sessionId = await waitForSessionAndSubscribe(ws, state.agentId, state.taskId)
  await waitForTurnDone(events, firstTurnStart, 'first turn')

  log('\n=== Step 5: 验证 WS assistant/result ===')
  if (!hasSdkMessage(events, 'assistant', firstTurnStart)) fail('WS 未收到 assistant')
  if (!hasSdkMessage(events, 'result', firstTurnStart)) fail('WS 未收到 result')
  log('assistant/result: ✅')

  log('\n=== Step 6: 验证 session/getMessages ===')
  const msgRes = await api('session/getMessages', { sessionId: state.sessionId })
  if (!msgRes.messages || msgRes.messages.length === 0) fail('getMessages 返回空')
  log(`getMessages: ${msgRes.messages.length} 条`)

  log('\n=== Step 7: session/interrupt ===')
  const interruptStart = events.length
  await api(
    'comment/create',
    buildTriggerCommentParams({
      taskId: state.taskId,
      agentId: state.agentId,
      content:
        'Start a long response and keep writing numbered lines until 5000. Do not stop early unless interrupted.',
    }),
  )
  await waitForTurnRunning(state.sessionId)
  const interruptResp = await api('session/interrupt', { sessionId: state.sessionId })
  if (interruptResp.interrupted !== true) fail('session/interrupt 返回值不正确')
  log('session/interrupt returned interrupted=true')
  await waitForInterrupt(events, interruptStart)

  log('\n✅ CodeBuddy daemon API e2e 验证通过')
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .catch((err) => {
      console.error(err.message)
      process.exitCode = 1
    })
    .finally(() => cleanup())
}
