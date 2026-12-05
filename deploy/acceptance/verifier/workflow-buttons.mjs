/**
 * 流程按钮验收脚本（v14，入库版）。
 *
 * 与一次性脚本 tmp/v14-run.mjs 的 case 对齐，但每个 case 由 runCase 创建 task（2 个 Agent），
 * 并在 finally 里 task/close：避免每个 case 的 warm session 长期占用 session cgroup pids。
 * 串行 gate 保证 runCase 创建的 case 同一时间最多 2 个 session。
 *
 * CLI:
 *   ACC_SERVER=http://127.0.0.1:<port> ACC_DAEMON_CFG=<daemon-config.json> \
 *     node deploy/acceptance/verifier/workflow-buttons.mjs [accept|reject|boundary|body|events]
 */
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

export const MAX_CONCURRENT_SESSIONS = 2
export const SESSIONS_PER_TASK = 2

/**
 * 串行 gate：一个 case 需要 2 个 Agent session，串行跑 case 即保证活跃 session <= 2。
 * 父任务 fixture 不经过 gate（只在父任务 case 段创建一次，结束时关闭）。
 */
export function createSerialSessionGate(options = {}) {
  const maxSessions = options.maxSessions ?? MAX_CONCURRENT_SESSIONS
  const sessionsPerTask = options.sessionsPerTask ?? SESSIONS_PER_TASK
  if (sessionsPerTask > maxSessions) {
    throw new Error('sessionsPerTask cannot exceed maxSessions')
  }
  let activeSessions = 0
  let tail = Promise.resolve()
  return {
    get activeSessions() {
      return activeSessions
    },
    async run(fn) {
      const previous = tail
      let release
      tail = new Promise((resolve) => {
        release = resolve
      })
      await previous
      activeSessions += sessionsPerTask
      try {
        return await fn()
      } finally {
        activeSessions -= sessionsPerTask
        release()
      }
    },
  }
}

export function createCaseRecorder() {
  const cases = []
  return {
    cases,
    record(name, expected, actual, extra = {}) {
      const item = { name, expected, actual, pass: expected === actual, ...extra }
      cases.push(item)
      return item
    },
  }
}

/**
 * runCase：创建 task（2 Agent）→ 跑 case → finally 关闭 task。
 * 关闭是主修复；daemon 的 5 分钟 idle 只是兜底。
 */
export function createWorkflowButtonsVerifier(dependencies) {
  const client = dependencies.client
  const gate = dependencies.gate ?? createSerialSessionGate()
  const recorder = dependencies.recorder ?? createCaseRecorder()
  async function runCase(name, fn, options = {}) {
    return gate.run(async () => {
      const task = await client.createTask(name, options.parentTaskId)
      try {
        return await fn(task)
      } finally {
        await client.closeTask(task.taskId)
      }
    })
  }
  return { runCase, recorder, gate }
}

/** 验收环境的 HTTP 客户端：保留一次性脚本的 login / post / upload / waitSession。 */
export function createWorkflowButtonsClient(options) {
  const serverUrl = options.serverUrl
  const computerToken = options.computerToken
  const humanAccount = options.humanAccount ?? 'admin'
  const humanPassword = options.humanPassword ?? 'acceptance-password'
  let humanToken = null
  let humanId = 1
  let humanName = 'Acceptance Admin'
  let repoId = 1
  // 测试可注入 waitSession 模拟超时；生产走默认实现。
  const waitSessionImpl = options.waitSession ?? waitSession

  async function post(method, params, headers = {}) {
    const response = await fetch(serverUrl + '/api/' + method, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(params),
    })
    let body = null
    try {
      body = await response.json()
    } catch {
      body = null
    }
    if (!response.ok) {
      const error = new Error(method + ' ' + response.status + ' ' + JSON.stringify(body))
      error.status = response.status
      error.code = body && body.code
      throw error
    }
    return body
  }

  function human(method, params) {
    return post(method, params, { authorization: 'Bearer ' + humanToken })
  }

  function agent(sessionId, method, params) {
    return post(method, params, {
      authorization: 'Computer ' + computerToken,
      'x-beecodeai-caller-session-id': String(sessionId),
    })
  }

  async function upload(taskId, filename, text) {
    const form = new FormData()
    form.append('taskId', String(taskId))
    form.append('file', new Blob([text], { type: 'text/markdown' }), filename)
    const response = await fetch(serverUrl + '/api/attachment/upload', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + humanToken },
      body: form,
    })
    const body = await response.json()
    if (!response.ok) throw new Error('upload ' + response.status + ' ' + JSON.stringify(body))
    return body
  }

  async function login() {
    const session = await post('auth/login', { account: humanAccount, password: humanPassword })
    humanToken = session.token
    humanId = session.user && session.user.id ? session.user.id : 1
    humanName = (session.user && session.user.displayName) || humanName
  }

  async function selectFirstRepo() {
    const repos = await human('repo/list', {})
    const items = Array.isArray(repos) ? repos : repos.items || []
    if (items[0]) repoId = items[0].id
  }

  async function waitSession(taskId, agentId, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const result = await human('session/list', {})
      const items = Array.isArray(result) ? result : result.items || []
      const session = items.find((item) => item.taskId === taskId && item.agentId === agentId)
      if (session) return session.id
      if (Date.now() > deadline) throw new Error('session timeout ' + taskId + '/' + agentId)
      await new Promise((resolve) => setTimeout(resolve, 400))
    }
  }

  async function createTask(title, taskParentId) {
    const task = await human('task/create', { repoId, title, timezone: 'Asia/Shanghai' })
    const taskId = task.id
    // task/create 已成功：后续任一步失败都必须关闭 task，否则 task + 2 个 session 会泄漏。
    try {
      if (taskParentId) await human('task/setParent', { id: taskId, parentTaskId: taskParentId })
      await human('comment/create', {
        taskId,
        content: '',
        agentChanges: [
          { action: 'assign_agent', agentId: 1 },
          { action: 'assign_agent', agentId: 2 },
          { action: 'assign_role', role: 'executor', toAgentId: 1 },
          { action: 'assign_role', role: 'reviewer', toAgentId: 2 },
        ],
      })
      return {
        taskId,
        executorSessionId: await waitSessionImpl(taskId, 1),
        reviewerSessionId: await waitSessionImpl(taskId, 2),
      }
    } catch (error) {
      await human('task/close', { id: taskId }).catch(() => {})
      throw error
    }
  }

  async function closeTask(taskId) {
    await human('task/close', { id: taskId })
  }

  async function stageOf(taskId) {
    const task = await human('task/get', { id: taskId })
    return task.workflowStage
  }

  async function state(taskId) {
    const task = await human('task/get', { id: taskId })
    return { stage: task.workflowStage, status: task.status, privilegedMode: task.privilegedMode }
  }

  async function events(taskId) {
    const result = await human('task/getEvents', { taskId })
    return (result.items || []).map((event) => ({
      id: event.id,
      type: event.type,
      action: event.workflowAction ?? null,
      authorType: event.authorType,
      authorId: event.authorId,
      reviewed: event.reviewed ?? false,
      reactionTo: event.reactionToEventId ?? null,
      content: (event.content || '').slice(0, 80),
    }))
  }

  return {
    post,
    human,
    agent,
    upload,
    login,
    selectFirstRepo,
    waitSession: waitSessionImpl,
    createTask,
    closeTask,
    stageOf,
    state,
    events,
    getHumanName: () => humanName,
    getHumanId: () => humanId,
    getRepoId: () => repoId,
  }
}

/** 全部验收 case；返回 cases / 任务映射 / event shapes。 */
export async function runWorkflowButtonCases(verifier, client, options = {}) {
  const only = options.only
  const recorder = verifier.recorder
  const tasks = {}
  const eventResults = {}

  const accept = (task, target) =>
    client.agent(task.reviewerSessionId, 'comment/create', {
      taskId: task.taskId,
      content: '',
      workflowAction: 'accept',
      reactionToEventId: target,
    })
  const reject = (task, target, reason) =>
    client.agent(task.reviewerSessionId, 'comment/create', {
      taskId: task.taskId,
      content: reason,
      workflowAction: 'reject',
      reactionToEventId: target,
    })
  const owner = (task, action, content) =>
    client.human('comment/create', { taskId: task.taskId, content, workflowAction: action })

  async function tryCall(fn) {
    try {
      const result = await fn()
      return { ok: true, eventId: result.id ?? null }
    } catch (error) {
      return {
        ok: false,
        status: error.status ?? null,
        code: error.code ?? null,
        message: String(error.message).slice(0, 180),
      }
    }
  }

  async function card(task, action, title) {
    const attachment = await client.upload(
      task.taskId,
      action + '-workflow-buttons.md',
      '# ' + title + '\n',
    )
    return client.agent(task.executorSessionId, 'comment/create', {
      taskId: task.taskId,
      content:
        '## ' +
        title +
        '\n\n请审阅。[@' +
        client.getHumanName() +
        '](mention://user/' +
        client.getHumanId() +
        ')\n\n[附件](' +
        attachment.attachmentRef +
        ')',
      workflowAction: action,
    })
  }

  async function drive(task, stage) {
    if (stage === 'discussing') return
    if (stage === 'developing') {
      await owner(task, 'confirm', '进入实施')
      return
    }
    if (stage === 'acceptance') {
      await drive(task, 'developing')
      const acceptance = await card(task, 'acceptance', '验收卡')
      await accept(task, acceptance.id)
      return
    }
    if (stage === 'done') {
      await drive(task, 'acceptance')
      await owner(task, 'confirm', '验收通过')
      return
    }
  }

  function record(name, expected, actual, extra = {}) {
    return recorder.record(name, expected, actual, extra)
  }

  /** 包一层：在 task 关闭前读取阶段，返回 { call, stage, taskId }。 */
  function stageCase(name, fn, caseOptions) {
    return verifier.runCase(
      name,
      async (task) => {
        const call = await fn(task)
        return { call, stage: await client.stageOf(task.taskId), taskId: task.taskId }
      },
      caseOptions,
    )
  }

  /** 包一层：不需要阶段，返回 { call, taskId }。 */
  function actionCase(name, fn, caseOptions) {
    return verifier.runCase(
      name,
      async (task) => {
        const call = await fn(task)
        return { call, taskId: task.taskId }
      },
      caseOptions,
    )
  }

  // ---------- accept transitions ----------
  if (!only || only === 'accept') {
    let result = await stageCase('accept-proposal-discussing', async (task) => {
      const proposal = await card(task, 'proposal', '提案-discussing')
      return tryCall(() => accept(task, proposal.id))
    })
    record('accept proposal/discussing → discussing', 'discussing', result.stage, {
      call: result.call,
      taskId: result.taskId,
    })

    result = await stageCase('accept-proposal-developing', async (task) => {
      await drive(task, 'developing')
      const proposal = await card(task, 'proposal', '提案-developing')
      return tryCall(() => accept(task, proposal.id))
    })
    record('accept proposal/developing → discussing', 'discussing', result.stage, {
      call: result.call,
      taskId: result.taskId,
    })

    result = await stageCase('accept-proposal-acceptance', async (task) => {
      await drive(task, 'acceptance')
      const proposal = await card(task, 'proposal', '提案-acceptance')
      return tryCall(() => accept(task, proposal.id))
    })
    record('accept proposal/acceptance → discussing', 'discussing', result.stage, {
      call: result.call,
      taskId: result.taskId,
    })

    result = await stageCase('accept-acceptance-developing', async (task) => {
      await drive(task, 'developing')
      const acceptance = await card(task, 'acceptance', '验收-developing')
      return tryCall(() => accept(task, acceptance.id))
    })
    record('accept acceptance/developing → acceptance', 'acceptance', result.stage, {
      call: result.call,
      taskId: result.taskId,
    })

    result = await stageCase('accept-acceptance-acceptance', async (task) => {
      await drive(task, 'acceptance')
      const acceptance = await card(task, 'acceptance', '验收-acceptance')
      return tryCall(() => accept(task, acceptance.id))
    })
    record('accept acceptance/acceptance → acceptance', 'acceptance', result.stage, {
      call: result.call,
      taskId: result.taskId,
    })
    tasks.acceptChip = result.taskId
  }

  // ---------- reject transitions ----------
  if (!only || only === 'reject') {
    let result = await stageCase('reject-proposal-discussing', async (task) => {
      const proposal = await card(task, 'proposal', '提案-reject-discussing')
      return tryCall(() => reject(task, proposal.id, '退回：讨论阶段补充依据。'))
    })
    record('reject proposal/discussing → discussing', 'discussing', result.stage, {
      call: result.call,
      taskId: result.taskId,
    })

    result = await stageCase('reject-proposal-developing', async (task) => {
      await drive(task, 'developing')
      const proposal = await card(task, 'proposal', '提案-reject-developing')
      return tryCall(() => reject(task, proposal.id, '退回：实施阶段需重写。'))
    })
    record('reject proposal/developing → developing', 'developing', result.stage, {
      call: result.call,
      taskId: result.taskId,
    })

    result = await stageCase('reject-proposal-acceptance', async (task) => {
      await drive(task, 'acceptance')
      const proposal = await card(task, 'proposal', '提案-reject-acceptance')
      return tryCall(() => reject(task, proposal.id, '退回：验收阶段提案需补充。'))
    })
    record('reject proposal/acceptance → acceptance', 'acceptance', result.stage, {
      call: result.call,
      taskId: result.taskId,
    })

    result = await stageCase('reject-acceptance-developing', async (task) => {
      await drive(task, 'developing')
      const acceptance = await card(task, 'acceptance', '验收-reject-developing')
      return tryCall(() => reject(task, acceptance.id, '退回：实施阶段验收卡不通过。'))
    })
    record('reject acceptance/developing → developing', 'developing', result.stage, {
      call: result.call,
      taskId: result.taskId,
    })

    result = await stageCase('reject-acceptance-acceptance', async (task) => {
      await drive(task, 'acceptance')
      const acceptance = await card(task, 'acceptance', '验收-reject-acceptance')
      return tryCall(() => reject(task, acceptance.id, '退回：验收证据不足，请补充截图。'))
    })
    record('reject acceptance/acceptance → developing', 'developing', result.stage, {
      call: result.call,
      taskId: result.taskId,
    })
    tasks.rejectChip = result.taskId

    result = await stageCase('accept-then-reject-acceptance', async (task) => {
      await drive(task, 'acceptance')
      const acceptance = await card(task, 'acceptance', '验收-accept-then-reject')
      const accepted = await tryCall(() => accept(task, acceptance.id))
      const rejected = await tryCall(() =>
        reject(task, acceptance.id, '退回：已审但证据不足。'),
      )
      return { accepted, rejected }
    })
    record('accept then reject same acceptance/acceptance → developing', 'developing', result.stage, {
      call: result.call,
      taskId: result.taskId,
    })
  }

  // ---------- boundaries ----------
  if (!only || only === 'boundary') {
    let result = await actionCase('boundary-owner-reject-discussing', async (task) =>
      tryCall(() => owner(task, 'reject', '负责人讨论阶段退回')),
    )
    record('owner reject / discussing → 409', 409, result.call.status, {
      call: result.call,
      taskId: result.taskId,
    })

    result = await actionCase('boundary-owner-reject-developing', async (task) => {
      await drive(task, 'developing')
      return tryCall(() => owner(task, 'reject', '负责人实施阶段退回'))
    })
    record('owner reject / developing → 409', 409, result.call.status, {
      call: result.call,
      taskId: result.taskId,
    })

    result = await actionCase('boundary-end-acceptance', async (task) => {
      await drive(task, 'acceptance')
      return tryCall(() => owner(task, 'end', '验收阶段结束'))
    })
    record('end / acceptance → 409', 409, result.call.status, {
      call: result.call,
      taskId: result.taskId,
    })

    result = await actionCase('boundary-reviewer-reject-no-pointer', async (task) => {
      await drive(task, 'acceptance')
      return tryCall(() =>
        client.agent(task.reviewerSessionId, 'comment/create', {
          taskId: task.taskId,
          content: '无指针退回',
          workflowAction: 'reject',
        }),
      )
    })
    record('reviewer reject without pointer → 400', 400, result.call.status, {
      call: result.call,
      taskId: result.taskId,
    })

    result = await actionCase('boundary-confirm-developing', async (task) => {
      await drive(task, 'developing')
      return tryCall(() => owner(task, 'confirm', '实施阶段确认'))
    })
    record('confirm / developing → 409', 409, result.call.status, {
      call: result.call,
      taskId: result.taskId,
    })

    result = await stageCase('owner-reject-acceptance', async (task) => {
      await drive(task, 'acceptance')
      return tryCall(() => owner(task, 'reject', '负责人验收退回'))
    })
    record('owner reject / acceptance → developing', 'developing', result.stage, {
      call: result.call,
      taskId: result.taskId,
    })
    tasks.ownerReject = result.taskId
  }

  // ---------- body rules (human optional / parent agent required) ----------
  if (!only || only === 'body') {
    let result = await stageCase('body-human-confirm-empty', async (task) =>
      tryCall(() =>
        client.human('comment/create', {
          taskId: task.taskId,
          content: '',
          workflowAction: 'confirm',
        }),
      ),
    )
    record('human confirm empty content → developing', 'developing', result.stage, {
      call: result.call,
      taskId: result.taskId,
    })

    // 父任务 fixture：只在父任务 case 段创建一次，结束时关闭。
    const parent = await client.createTask('workflow-buttons-parent')
    try {
      result = await actionCase(
        'body-parent-confirm-empty',
        async (task) =>
          tryCall(() =>
            client.agent(parent.executorSessionId, 'comment/create', {
              taskId: task.taskId,
              content: '',
              workflowAction: 'confirm',
            }),
          ),
        { parentTaskId: parent.taskId },
      )
      record('parent agent confirm empty → 400', 400, result.call.status, {
        call: result.call,
        taskId: result.taskId,
      })

      result = await stageCase(
        'body-parent-confirm-with-content',
        async (task) =>
          tryCall(() =>
            client.agent(parent.executorSessionId, 'comment/create', {
              taskId: task.taskId,
              content: '父任务代行确认',
              workflowAction: 'confirm',
            }),
          ),
        { parentTaskId: parent.taskId },
      )
      record('parent agent confirm with content → developing', 'developing', result.stage, {
        call: result.call,
        taskId: result.taskId,
      })

      result = await actionCase(
        'body-parent-reject-empty',
        async (task) => {
          await drive(task, 'acceptance')
          return tryCall(() =>
            client.agent(parent.executorSessionId, 'comment/create', {
              taskId: task.taskId,
              content: '',
              workflowAction: 'reject',
            }),
          )
        },
        { parentTaskId: parent.taskId },
      )
      record('parent agent reject empty → 400', 400, result.call.status, {
        call: result.call,
        taskId: result.taskId,
      })

      result = await stageCase(
        'body-parent-reject-with-content',
        async (task) => {
          await drive(task, 'acceptance')
          return tryCall(() =>
            client.agent(parent.executorSessionId, 'comment/create', {
              taskId: task.taskId,
              content: '父任务代行退回：证据不足',
              workflowAction: 'reject',
            }),
          )
        },
        { parentTaskId: parent.taskId },
      )
      record('parent agent reject with content → developing', 'developing', result.stage, {
        call: result.call,
        taskId: result.taskId,
      })
    } finally {
      await client.closeTask(parent.taskId)
    }
  }

  // ---------- event shapes ----------
  if (!only || only === 'events') {
    if (tasks.rejectChip) eventResults.rejectChip = await client.events(tasks.rejectChip)
    if (tasks.acceptChip) eventResults.acceptChip = await client.events(tasks.acceptChip)
    if (tasks.ownerReject) eventResults.ownerReject = await client.events(tasks.ownerReject)
  }

  return { cases: recorder.cases, tasks, events: eventResults }
}

async function main() {
  const serverUrl = process.env.ACC_SERVER
  const daemonConfigPath = process.env.ACC_DAEMON_CFG
  if (!serverUrl || !daemonConfigPath) {
    throw new Error('ACC_SERVER and ACC_DAEMON_CFG are required')
  }
  const computerToken = JSON.parse(fs.readFileSync(daemonConfigPath, 'utf8')).computerToken
  const outDir = process.env.ACC_OUT_DIR
    ? path.resolve(process.env.ACC_OUT_DIR)
    : path.resolve('tmp/workflow-buttons-results')
  const client = createWorkflowButtonsClient({ serverUrl, computerToken })
  await client.login()
  await client.selectFirstRepo()
  const verifier = createWorkflowButtonsVerifier({ client })
  const result = await runWorkflowButtonCases(verifier, client, { only: process.argv[2] })
  fs.mkdirSync(outDir, { recursive: true })
  fs.writeFileSync(path.join(outDir, 'run.json'), JSON.stringify(result, null, 2))
  console.log(JSON.stringify(result, null, 2))
  const failed = result.cases.filter((item) => !item.pass)
  if (failed.length > 0) process.exitCode = 1
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (isMain) {
  main().catch((error) => {
    console.error('FAIL', error.message)
    process.exit(1)
  })
}
