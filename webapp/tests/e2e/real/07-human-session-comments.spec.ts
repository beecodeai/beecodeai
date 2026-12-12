import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { APIRequestContext, APIResponse, BrowserContext } from '@playwright/test'
import WebSocket from 'ws'
import { STORAGE_KEYS } from '@/constants/config'
import { expect, runPrefix, serverUrl, test, webappUrl } from './fixtures'

type SessionResult = {
  token: string
  user: { id: number; displayName: string }
  authSession: { id: number }
}

const execFileAsync = promisify(execFile)

async function post(
  request: APIRequestContext,
  method: string,
  body: Record<string, unknown>,
  token?: string,
): Promise<APIResponse> {
  return request.post(`${serverUrl}/api/${method}`, {
    data: body,
    ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
  })
}

async function ok<T>(response: APIResponse, method: string): Promise<T> {
  expect(response.status(), `${method} failed: ${await response.text()}`).toBe(200)
  return (await response.json()) as T
}

async function login(request: APIRequestContext, account: string, password: string) {
  return ok<SessionResult>(await post(request, 'auth/login', { account, password }), 'auth/login')
}

function websocketUrl(): string {
  const url = new URL('/api/ws/stream', serverUrl)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.href
}

async function connect(token: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(websocketUrl(), ['beecodeai.session', `beecodeai.token.${token}`])
    socket.once('open', () => resolve(socket))
    socket.once('error', reject)
  })
}

async function expectAnonymousWebSocketRejected(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = new WebSocket(websocketUrl())
    socket.once('open', () => {
      socket.close()
      reject(new Error('anonymous Human WebSocket unexpectedly opened'))
    })
    socket.once('unexpected-response', (_request, response) => {
      expect(response.statusCode).toBe(401)
      response.resume()
      resolve()
    })
    socket.once('error', () => resolve())
  })
}

function frames(socket: WebSocket): Record<string, any>[] {
  const result: Record<string, any>[] = []
  socket.on('message', (value) => result.push(JSON.parse(String(value))))
  return result
}

async function waitFor(check: () => boolean): Promise<void> {
  await expect.poll(check, { timeout: 5_000 }).toBe(true)
}

async function waitForClose(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return
  await new Promise<void>((resolve) => socket.once('close', () => resolve()))
}

async function uploadPng(request: APIRequestContext, token: string, taskId?: number) {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  )
  return ok<{ attachmentRef: string }>(
    await request.post(`${serverUrl}/api/attachment/upload`, {
      headers: { Authorization: `Bearer ${token}` },
      multipart: {
        // 评论里的附件必须随任务上传：孤儿附件只有上传者能读，其他成员会 403
        ...(taskId === undefined ? {} : { taskId: String(taskId) }),
        file: { name: 'shared.png', mimeType: 'image/png', buffer: png },
      },
    }),
    'attachment/upload',
  )
}

async function createTask(
  request: APIRequestContext,
  token: string,
  teamId: number,
  suffix: string,
  memberUserId?: number,
) {
  const repo = await ok<{ id: number }>(
    await post(
      request,
      'repo/create',
      {
        teamId,
        name: `${runPrefix}-${suffix}`,
        repoType: 'git',
        gitUrl: `https://example.test/${runPrefix}-${suffix}.git`,
      },
      token,
    ),
    'repo/create',
  )
  // 任务访问判定按团队成员：让成员先入团队，才能评论/订阅该任务。
  if (memberUserId !== undefined) {
    await ok(
      await post(request, 'team/addMember', { teamId, userId: memberUserId }, token),
      'team/addMember',
    )
  }
  return ok<{ id: number }>(
    await post(
      request,
      'task/create',
      { repoId: repo.id, title: `${runPrefix} ${suffix}`, timezone: 'UTC' },
      token,
    ),
    'task/create',
  )
}

async function setSession(context: BrowserContext, token: string): Promise<void> {
  await context.addInitScript(
    ([serverKey, sessionKey, origin, value]) => {
      localStorage.setItem(serverKey, origin)
      localStorage.setItem(sessionKey, value)
    },
    [
      STORAGE_KEYS.SERVER_URL,
      `beecodeai.humanSession:${new URL(webappUrl).origin}`,
      webappUrl,
      token,
    ] as const,
  )
}

async function seedLegacyBossComment(taskId: number): Promise<void> {
  const source = process.env.PG_APP_DATABASE_URL
  const databaseName = process.env.ST5_DATABASE_NAME
  if (!source || !databaseName) throw new Error('Acceptance database environment is required')
  if (!Number.isInteger(taskId) || taskId <= 0) throw new Error('Invalid acceptance task id')
  if (!/^beecodeai_test_r[a-z0-9]+$/.test(databaseName))
    throw new Error('Invalid acceptance database name')
  const url = new URL(source)
  const createdAt = Date.now()
  const sql = `
    WITH inserted AS (
      INSERT INTO "taskEvents"
        ("taskId", "type", "authorId", "authorType", "authorTaskId", "createdAt", "content")
      VALUES
        (${taskId}, 'comment', NULL, 'user', NULL, ${createdAt}, 'Legacy Boss comment')
      RETURNING "id"
    )
    UPDATE "tasks"
    SET "lastEventId" = inserted."id", "updatedAt" = ${createdAt}
    FROM inserted
    WHERE "tasks"."id" = ${taskId};
  `
  await execFileAsync('psql', ['-v', 'ON_ERROR_STOP=1', '-c', sql], {
    env: {
      ...process.env,
      PGHOST: url.hostname,
      PGPORT: url.port || '5432',
      PGUSER: decodeURIComponent(url.username),
      PGPASSWORD: decodeURIComponent(url.password),
      PGDATABASE: databaseName,
    },
  })
}

test('one Human keeps independent HTTP, WS and file access across three logins', async ({
  request,
}) => {
  const account = process.env.ST5_HUMAN_ACCOUNT!
  const password = process.env.ST5_HUMAN_PASSWORD!
  expect((await post(request, 'auth/me', {})).status()).toBe(401)
  await expectAnonymousWebSocketRejected()
  const sessionA = await login(request, account, password)
  const sessionB = await login(request, account, password)
  const sessionC = await login(request, account, password)
  expect(
    new Set([sessionA.authSession.id, sessionB.authSession.id, sessionC.authSession.id]).size,
  ).toBe(3)
  expect(new Set([sessionA.token, sessionB.token, sessionC.token]).size).toBe(3)

  const wsA = await connect(sessionA.token)
  const wsB = await connect(sessionB.token)
  const wsC = await connect(sessionC.token)
  expect([wsA, wsB, wsC].every((socket) => socket.protocol === 'beecodeai.session')).toBe(true)

  const attachment = await uploadPng(request, sessionA.token)
  const accessA = await ok<{ accessPath: string }>(
    await post(request, 'file/createAccessUrl', { ref: attachment.attachmentRef }, sessionA.token),
    'file/createAccessUrl A',
  )
  const accessB = await ok<{ accessPath: string }>(
    await post(request, 'file/createAccessUrl', { ref: attachment.attachmentRef }, sessionB.token),
    'file/createAccessUrl B',
  )
  expect(accessA.accessPath).not.toBe(accessB.accessPath)
  expect((await request.get(new URL(accessA.accessPath, serverUrl).href)).status()).toBe(200)
  expect((await request.get(new URL(accessB.accessPath, serverUrl).href)).status()).toBe(200)

  const closedA = waitForClose(wsA)
  await ok(await post(request, 'auth/logout', {}, sessionA.token), 'auth/logout A')
  await closedA
  expect((await request.get(new URL(accessA.accessPath, serverUrl).href)).status()).toBe(401)
  expect((await request.get(new URL(accessB.accessPath, serverUrl).href)).status()).toBe(200)
  expect((await post(request, 'auth/me', {}, sessionB.token)).status()).toBe(200)
  expect(wsB.readyState).toBe(WebSocket.OPEN)
  expect(wsC.readyState).toBe(WebSocket.OPEN)
  wsB.close()
  wsC.close()
  await Promise.all([waitForClose(wsB), waitForClose(wsC)])
})

test('two Humans see canonical display names and per-Session file URLs in the real timeline', async ({
  browser,
  request,
}) => {
  const adminAccount = process.env.ST5_HUMAN_ACCOUNT!
  const adminPassword = process.env.ST5_HUMAN_PASSWORD!
  const memberEmail = `${runPrefix}-member@example.test`
  const memberPassword = 'member-password'
  const admin = await login(request, adminAccount, adminPassword)
  // 管理员显示名由服务端预创建决定，不从测试里写死。
  const adminName = admin.user.displayName
  const invite = await ok<{ inviteCode: string }>(
    await post(request, 'user/createInvite', { account: memberEmail }, admin.token),
    'user/createInvite',
  )
  const member = await ok<SessionResult>(
    await post(request, 'auth/completeInvite', {
      account: memberEmail,
      inviteCode: invite.inviteCode,
      displayName: 'ST5 Member',
      password: memberPassword,
    }),
    'auth/completeInvite',
  )
  expect(admin.token).not.toBe(member.token)

  // 代码库与任务都归团队：本轮自建团队，成员入团队后才能评论该任务
  const team = await ok<{ id: number }>(
    await post(request, 'team/create', { name: `${runPrefix} Human Comments Team` }, admin.token),
    'team/create',
  )
  const task = await createTask(request, admin.token, team.id, 'human-comments', member.user.id)
  const wsAdmin = await connect(admin.token)
  const wsMember = await connect(member.token)
  const adminFrames = frames(wsAdmin)
  const memberFrames = frames(wsMember)
  for (const [socket, requestId] of [
    [wsAdmin, 'admin-subscribe'],
    [wsMember, 'member-subscribe'],
  ] as const) {
    socket.send(
      JSON.stringify({
        type: 'subscribe-task',
        requestId,
        taskId: task.id,
        lastEventId: 0,
      }),
    )
  }
  await waitFor(
    () =>
      adminFrames.some((frame) => frame.type === 'subscribe-task-response') &&
      memberFrames.some((frame) => frame.type === 'subscribe-task-response'),
  )

  const attachment = await uploadPng(request, admin.token, task.id)
  const adminContent = `Admin shared ![shared](${attachment.attachmentRef})`
  const memberContent = 'Member replied'
  const adminComment = await ok<{
    authorDisplayName: string
    fileAccessPaths: Record<string, string>
  }>(
    await post(
      request,
      'comment/create',
      {
        taskId: task.id,
        content: adminContent,
        attachmentRefs: [attachment.attachmentRef],
      },
      admin.token,
    ),
    'comment/create admin',
  )
  expect(adminComment.authorDisplayName).toBe(adminName)
  await ok(
    await post(
      request,
      'comment/create',
      { taskId: task.id, content: memberContent, attachmentRefs: [] },
      member.token,
    ),
    'comment/create member',
  )

  await waitFor(() =>
    memberFrames.some(
      (frame) =>
        frame.type === 'task-event' &&
        frame.event.content === adminContent &&
        frame.event.authorDisplayName === adminName &&
        frame.event.fileAccessPaths?.[attachment.attachmentRef],
    ),
  )
  await waitFor(() =>
    adminFrames.some(
      (frame) =>
        frame.type === 'task-event' &&
        frame.event.content === memberContent &&
        frame.event.authorDisplayName === 'ST5 Member',
    ),
  )
  const memberEvent = memberFrames.find(
    (frame) => frame.type === 'task-event' && frame.event.content === adminContent,
  ).event
  expect(memberEvent.fileAccessPaths[attachment.attachmentRef]).not.toBe(
    adminComment.fileAccessPaths[attachment.attachmentRef],
  )
  await seedLegacyBossComment(task.id)

  const adminContext = await browser.newContext({ baseURL: process.env.PLAYWRIGHT_BASE_URL })
  const memberContext = await browser.newContext({ baseURL: process.env.PLAYWRIGHT_BASE_URL })
  await setSession(adminContext, admin.token)
  await setSession(memberContext, member.token)
  const adminPage = await adminContext.newPage()
  const memberPage = await memberContext.newPage()
  await Promise.all([
    adminPage.goto(`/home/tasks/${task.id}`),
    memberPage.goto(`/home/tasks/${task.id}`),
  ])
  for (const [page, otherName] of [
    [adminPage, 'ST5 Member'],
    [memberPage, adminName],
  ] as const) {
    const timeline = page.getByTestId('virtuoso-item-list')
    // 本人评论显示「我」，对方显示规范 displayName。
    await expect(timeline.getByText('我', { exact: true })).toBeVisible()
    await expect(timeline.getByText(otherName, { exact: true })).toBeVisible()
    await expect(timeline.getByText(memberContent, { exact: true })).toBeVisible()
    await expect(timeline.getByText('未知用户', { exact: true })).toBeVisible()
    await expect(timeline.getByText('Legacy Boss comment', { exact: true })).toBeVisible()
    await expect(timeline.getByRole('img', { name: 'shared' })).toBeVisible()
  }
  const adminImageUrl = await adminPage.getByRole('img', { name: 'shared' }).getAttribute('src')
  const memberImageUrl = await memberPage.getByRole('img', { name: 'shared' }).getAttribute('src')
  expect(adminImageUrl).not.toBe(memberImageUrl)

  wsAdmin.close()
  wsMember.close()
  await Promise.all([waitForClose(wsAdmin), waitForClose(wsMember)])
  await Promise.all([adminContext.close(), memberContext.close()])
})
