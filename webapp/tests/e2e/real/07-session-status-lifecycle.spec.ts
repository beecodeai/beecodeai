import { execFile } from 'node:child_process'
import { mkdir, readdir, readFile, readlink, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  anchorComputer,
  createTeam,
  currentHumanToken,
  expect,
  rpc,
  runPrefix,
  test,
} from './fixtures'
import {
  completedTurn,
  EventObserver,
  isUserPromptContaining,
  waitForSessionEvent,
} from './session-observer.mjs'

const execFileAsync = promisify(execFile)

interface SessionRow {
  id: number
  taskId: number
  agentId: number
  desiredState: 'active' | 'ended'
  desiredReason: string | null
  lastStatus: string | null
}

interface ActiveSessionStatus {
  sessionId: number
  runtimePresent: true
  lastStatus: 'idle' | 'turn_running' | 'turn_error'
  workdir: string
  checkpoint: {
    runtimeType: string | null
    runtimeSessionId: string | null
    lastConsumedEventId: number
    taskId: number | null
    agentId: number | null
  } | null
}

function sdkContentBlocks(event: unknown): unknown[] {
  if (!event || typeof event !== 'object') return []
  const value = event as { type?: unknown; data?: unknown }
  if (value.type !== 'SDKMessage' || !value.data || typeof value.data !== 'object') return []
  const message = (value.data as { message?: unknown }).message
  if (!message || typeof message !== 'object') return []
  const content = (message as { content?: unknown }).content
  return Array.isArray(content) ? content : []
}

function bashSleepToolUseId(event: unknown, seconds: number): string | null {
  for (const block of sdkContentBlocks(event)) {
    if (!block || typeof block !== 'object') continue
    const value = block as {
      type?: unknown
      name?: unknown
      id?: unknown
      input?: { command?: unknown }
    }
    if (
      value.type === 'tool_use' &&
      value.name === 'Bash' &&
      typeof value.id === 'string' &&
      typeof value.input?.command === 'string' &&
      new RegExp(`^\\s*sleep\\s+${seconds}(?=\\s*(?:$|&&|\\|\\||;))`, 'u').test(value.input.command)
    ) {
      return value.id
    }
  }
  return null
}

function successfulToolResult(event: unknown, toolUseId: string): boolean {
  return sdkContentBlocks(event).some((block) => {
    if (!block || typeof block !== 'object') return false
    const value = block as { type?: unknown; tool_use_id?: unknown; is_error?: unknown }
    return (
      value.type === 'tool_result' && value.tool_use_id === toolUseId && value.is_error !== true
    )
  })
}

function assistantTextContains(event: unknown, expected: string): boolean {
  return sdkContentBlocks(event).some((block) => {
    if (!block || typeof block !== 'object') return false
    const value = block as { type?: unknown; text?: unknown }
    return value.type === 'text' && typeof value.text === 'string' && value.text.includes(expected)
  })
}

function acceptanceProvider(content: string) {
  const values = new Map<string, string>()
  for (const line of content.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const separator = trimmed.indexOf('=')
    if (separator < 1) throw new Error('Invalid acceptance env line')
    values.set(trimmed.slice(0, separator), trimmed.slice(separator + 1))
  }
  const required = (name: string) => {
    const value = values.get(name)
    if (!value) throw new Error(`Missing acceptance configuration: ${name}`)
    return value
  }
  return {
    apiKey: required('ACCEPTANCE_ANTHROPIC_API_KEY'),
    anthropicUrl: required('ACCEPTANCE_ANTHROPIC_BASE_URL'),
    modelId: required('ACCEPTANCE_ANTHROPIC_MODEL'),
  }
}

async function initializeRepository(path: string) {
  await rm(path, { recursive: true, force: true })
  await mkdir(path, { recursive: true })
  await writeFile(join(path, 'README.md'), '# Session lifecycle acceptance\n')
  for (const args of [
    ['init', '-b', 'main'],
    ['config', 'user.email', 'acceptance@beecodeai.local'],
    ['config', 'user.name', 'BeeCodeAI Acceptance'],
    ['add', 'README.md'],
    ['commit', '-m', 'initial'],
  ]) {
    await execFileAsync('git', args, { cwd: path })
  }
}

async function findRuntimeWorkerPid(sessionId: number, workdir: string): Promise<number> {
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/u.test(entry)) continue
    try {
      const command = (await readFile(`/proc/${entry}/cmdline`, 'utf8')).split('\0')
      const workerIndex = command.findIndex(
        (argument, index) => argument === 'worker' && command[index - 1] === '__internal',
      )
      const sessionIndex = command.indexOf('--session-id')
      if (
        workerIndex > 0 &&
        sessionIndex > workerIndex &&
        command[sessionIndex + 1] === String(sessionId) &&
        (await readlink(`/proc/${entry}/cwd`)) === workdir
      ) {
        return Number(entry)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  throw new Error(`Runtime Worker not found for Session ${sessionId}`)
}

async function findAcceptanceDaemonPid(port: string): Promise<number> {
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/u.test(entry)) continue
    try {
      const command = (await readFile(`/proc/${entry}/cmdline`, 'utf8')).split('\0')
      if (!command.includes('dist/index.js')) continue
      const environment = (await readFile(`/proc/${entry}/environ`, 'utf8')).split('\0')
      if (
        environment.includes('BEECODEAI_ENV=acceptance') &&
        environment.includes(`BEECODEAI_PORT=${port}`)
      ) {
        return Number(entry)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  throw new Error(`Acceptance Daemon not found on port ${port}`)
}

test('real LLM Session lifecycle keeps reusable identity and exposes failures', async ({
  page,
  request,
}, testInfo) => {
  test.setTimeout(540_000)
  const envFile = process.env.ST5_ACCEPTANCE_ENV_FILE
  const daemonPort = process.env.ST5_DAEMON_PORT
  if (!envFile) throw new Error('ST5_ACCEPTANCE_ENV_FILE is required')
  if (!daemonPort) throw new Error('ST5_DAEMON_PORT is required')
  const computer = await anchorComputer(request)
  const repositoryPath = resolve('tmp', `${runPrefix}-session-lifecycle`)
  const agentName = `${runPrefix} Session Agent`
  const firstReply = `${runPrefix}-first-reply`
  const recoveredReply = `${runPrefix}-recovered-reply`

  await initializeRepository(repositoryPath)
  let observer: EventObserver | undefined
  try {
    const providerConfig = acceptanceProvider(await readFile(envFile, 'utf8'))
    const provider = await rpc<{ id: number }>(request, 'modelProvider/create', {
      name: `${runPrefix} Session Provider`,
      apiKey: providerConfig.apiKey,
      anthropicUrl: providerConfig.anthropicUrl,
      models: [{ id: providerConfig.modelId }],
    })
    const agent = await rpc<{ id: number }>(request, 'agent/create', {
      name: agentName,
      computerId: computer.id,
      providerId: provider.id,
      builtinModel: '',
      modelId: providerConfig.modelId,
      modelApi: 'anthropic.messages',
      reasoningEffort: null,
      description: 'Real Session lifecycle acceptance Agent',
      runtimeType: 'claude',
    })
    const team = await createTeam(request, 'Session Team')
    const repo = await rpc<{ id: number }>(request, 'repo/create', {
      teamId: team.id,
      name: `${runPrefix} Session Repo`,
      repoType: 'local_path',
      computerId: computer.id,
      localPath: repositoryPath,
    })
    // 成员只能在创建/评论时显式指定：正文 @ 不再自动分配（评论的 @ 只是点名）。
    const task = await rpc<{ id: number }>(request, 'task/create', {
      repoId: repo.id,
      title: `${runPrefix} Session lifecycle`,
      description: 'Real LLM and Session status acceptance',
      timezone: 'UTC',
      agentChanges: [{ action: 'assign_agent', agentId: agent.id }],
    })
    const sessions = () =>
      rpc<{ items: SessionRow[] }>(request, 'session/list', { taskId: task.id })
    const commentsContain = async (marker: string) => {
      const comments = await rpc<{ items: Array<{ content: string; authorType: string }> }>(
        request,
        'task/getEvents',
        { taskId: task.id },
      )
      return comments.items.some(
        (comment) => comment.authorType === 'agent' && comment.content.includes(marker),
      )
    }

    const firstPromptEvent = await rpc<{ id: number }>(request, 'comment/create', {
      taskId: task.id,
      content: `[@${agentName}](mention://agent/${agent.id}) 请先使用 Bash 执行 sleep 8，然后通过任务评论回复 ${firstReply}。`,
      attachmentRefs: [],
    })
    await expect
      .poll(async () => (await sessions()).items[0]?.lastStatus, { timeout: 90_000 })
      .toBe('turn_running')
    const firstSession = (await sessions()).items[0]
    expect(firstSession).toBeTruthy()
    observer = new EventObserver({
      serverUrl: process.env.PLAYWRIGHT_SERVER_URL!,
      token: currentHumanToken(),
    })
    await observer.connect()
    await observer.subscribeSession(firstSession.id)
    await page.goto(`/home/tasks/${task.id}`)
    await expect(
      page.locator('[data-state="running"]').filter({ hasText: agentName }).last(),
    ).toBeVisible()
    const runningScreenshot = testInfo.outputPath('session-running.png')
    await page.screenshot({ path: runningScreenshot, fullPage: true })
    await testInfo.attach('session-running', { path: runningScreenshot, contentType: 'image/png' })

    const inputEvent = await waitForSessionEvent(
      observer,
      firstSession.id,
      (event: unknown) => isUserPromptContaining(event, 'sleep 8'),
      'first Human input',
    )
    let firstToolUseId: string | null = null
    const toolUseEvent = await waitForSessionEvent(
      observer,
      firstSession.id,
      (event: unknown) => {
        firstToolUseId = bashSleepToolUseId(event, 8)
        return firstToolUseId !== null
      },
      'sleep 8 tool call',
    )
    const toolResultEvent = await waitForSessionEvent(
      observer,
      firstSession.id,
      (event: unknown) => successfulToolResult(event, firstToolUseId!),
      'sleep 8 tool result',
    )
    const outputEvent = await waitForSessionEvent(
      observer,
      firstSession.id,
      (event: unknown) => assistantTextContains(event, firstReply),
      'first assistant output',
    )
    const completedEvent = await waitForSessionEvent(
      observer,
      firstSession.id,
      completedTurn,
      'first completed turn',
    )
    await expect.poll(() => commentsContain(firstReply), { timeout: 120_000 }).toBe(true)
    await expect
      .poll(async () => (await sessions()).items[0]?.lastStatus, { timeout: 30_000 })
      .toBe('idle')
    const completedStatus = await rpc<ActiveSessionStatus>(request, 'session/status', {
      sessionId: firstSession.id,
    })
    expect(completedStatus.runtimePresent).toBe(true)
    expect(completedStatus.checkpoint).toMatchObject({
      taskId: task.id,
      agentId: agent.id,
      runtimeType: 'claude',
      runtimeSessionId: expect.any(String),
    })
    expect(completedStatus.checkpoint!.lastConsumedEventId).toBeGreaterThanOrEqual(
      firstPromptEvent.id,
    )
    await testInfo.attach('human-event-runtime-evidence', {
      body: Buffer.from(
        JSON.stringify({
          promptEventId: firstPromptEvent.id,
          checkpoint: completedStatus.checkpoint,
          sessionEventTypes: [
            (inputEvent as { type: string }).type,
            (toolUseEvent as { type: string }).type,
            (toolResultEvent as { type: string }).type,
            (outputEvent as { type: string }).type,
            (completedEvent as { type: string }).type,
          ],
        }),
      ),
      contentType: 'application/json',
    })

    await rpc(request, 'session/close', { sessionId: firstSession.id })
    await expect
      .poll(async () => (await sessions()).items[0]?.desiredState, { timeout: 30_000 })
      .toBe('ended')
    await rpc(request, 'comment/create', {
      taskId: task.id,
      content: '恢复同一 Session 后，请先使用 Bash 执行 sleep 20，再通过任务评论回复本轮完成。',
      attachmentRefs: [],
    })
    await expect
      .poll(async () => {
        const items = (await sessions()).items
        return { count: items.length, id: items[0]?.id, state: items[0]?.desiredState }
      })
      .toEqual({ count: 1, id: firstSession.id, state: 'active' })
    await expect
      .poll(async () => (await sessions()).items[0]?.lastStatus, { timeout: 60_000 })
      .toBe('turn_running')
    const runningStatus = await rpc<ActiveSessionStatus>(request, 'session/status', {
      sessionId: firstSession.id,
    })
    expect(runningStatus.runtimePresent).toBe(true)
    process.kill(await findRuntimeWorkerPid(firstSession.id, runningStatus.workdir), 'SIGKILL')
    await expect
      .poll(async () => (await sessions()).items[0]?.lastStatus, { timeout: 30_000 })
      .toBe('failed')
    await page.reload()
    await expect(
      page.locator('[data-state="failed"]').filter({ hasText: agentName }).last(),
    ).toBeVisible()
    const failedScreenshot = testInfo.outputPath('session-runtime-failed.png')
    await page.screenshot({ path: failedScreenshot, fullPage: true })
    await testInfo.attach('session-runtime-failed', {
      path: failedScreenshot,
      contentType: 'image/png',
    })

    await rpc(request, 'session/close', { sessionId: firstSession.id })
    await page.reload()
    await expect(
      page.locator('[data-state="closed"]').filter({ hasText: agentName }).last(),
    ).toBeVisible()
    const failedClosedScreenshot = testInfo.outputPath('session-runtime-failed-closed.png')
    await page.screenshot({ path: failedClosedScreenshot, fullPage: true })
    await testInfo.attach('session-runtime-failed-closed', {
      path: failedClosedScreenshot,
      contentType: 'image/png',
    })

    await rpc(request, 'comment/create', {
      taskId: task.id,
      content: `Runtime 已恢复后，请通过任务评论回复 ${recoveredReply}。`,
      attachmentRefs: [],
    })
    await expect.poll(() => commentsContain(recoveredReply), { timeout: 120_000 }).toBe(true)
    await expect
      .poll(async () => {
        const items = (await sessions()).items
        return { count: items.length, id: items[0]?.id }
      })
      .toEqual({ count: 1, id: firstSession.id })

    await rpc(request, 'task/close', { id: task.id })
    await rpc(request, 'task/reopen', { id: task.id })
    await expect
      .poll(async () => {
        const current = await rpc<{
          agentIds: number[]
          pausedAgentIds: number[]
        }>(request, 'task/get', { id: task.id })
        return { active: current.agentIds, paused: current.pausedAgentIds }
      })
      .toEqual({ active: [], paused: [agent.id] })
    await page.reload()
    await expect(
      page.locator('[data-state="closed"]').filter({ hasText: agentName }).last(),
    ).toBeVisible()
    const reopenedScreenshot = testInfo.outputPath('task-reopened-agent-paused.png')
    await page.screenshot({ path: reopenedScreenshot, fullPage: true })
    await testInfo.attach('task-reopened-agent-paused', {
      path: reopenedScreenshot,
      contentType: 'image/png',
    })

    await rpc(request, 'comment/create', {
      taskId: task.id,
      content: '',
      agentChanges: [{ action: 'resume_agent', agentId: agent.id }],
    })
    await expect
      .poll(
        async () => {
          const items = (await sessions()).items
          return { count: items.length, id: items[0]?.id, state: items[0]?.desiredState }
        },
        { timeout: 60_000 },
      )
      .toEqual({ count: 1, id: firstSession.id, state: 'active' })

    const daemonPid = await findAcceptanceDaemonPid(daemonPort)
    process.kill(daemonPid, 'SIGSTOP')
    try {
      await rpc(request, 'session/close', { sessionId: firstSession.id })
      await page.reload()
      await expect(
        page.locator('[data-state="stopping"]').filter({ hasText: agentName }).last(),
      ).toBeVisible()
      const stoppingScreenshot = testInfo.outputPath('session-stopping.png')
      await page.screenshot({ path: stoppingScreenshot, fullPage: true })
      await testInfo.attach('session-stopping', {
        path: stoppingScreenshot,
        contentType: 'image/png',
      })

      await expect
        .poll(
          async () =>
            (
              await rpc<{ reachability: string }>(request, 'computer/get', {
                id: computer.id,
              })
            ).reachability,
          { timeout: 130_000 },
        )
        .toBe('offline')
      await page.reload()
      await expect(
        page.locator('[data-state="closed"]').filter({ hasText: agentName }).last(),
      ).toBeVisible()
      const closedScreenshot = testInfo.outputPath('session-computer-offline.png')
      await page.screenshot({ path: closedScreenshot, fullPage: true })
      await testInfo.attach('session-computer-offline', {
        path: closedScreenshot,
        contentType: 'image/png',
      })
    } finally {
      process.kill(daemonPid, 'SIGCONT')
    }
    await expect
      .poll(
        async () =>
          (await rpc<{ reachability: string }>(request, 'computer/get', { id: computer.id }))
            .reachability,
        { timeout: 60_000 },
      )
      .toBe('online')

    await rpc(request, 'session/abandon', { sessionId: firstSession.id })
    await rpc(request, 'comment/create', {
      taskId: task.id,
      content: '废弃后新建 Session 验收。',
      attachmentRefs: [],
    })
    await expect
      .poll(
        async () => {
          const items = (await sessions()).items
          return {
            count: items.length,
            oldReason: items.find((item) => item.id === firstSession.id)?.desiredReason,
            newId: items.find((item) => item.id !== firstSession.id)?.id,
          }
        },
        { timeout: 60_000 },
      )
      .toEqual({ count: 2, oldReason: 'abandon', newId: expect.any(Number) })
    await rpc(request, 'task/close', { id: task.id })
  } finally {
    observer?.close()
    await rm(repositoryPath, { recursive: true, force: true })
  }
})
