import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { APIRequestContext, APIResponse, BrowserContext } from '@playwright/test'
import { STORAGE_KEYS } from '@/constants/config'
import {
  anchorComputer,
  currentHumanToken,
  currentHumanUserId,
  expect,
  runPrefix,
  serverUrl,
  test,
  webappUrl,
} from './fixtures'

type SessionResult = { token: string; user: { id: number; displayName: string } }

const execFileAsync = promisify(execFile)

async function post(
  request: APIRequestContext,
  method: string,
  body: Record<string, unknown>,
  token?: string,
): Promise<APIResponse> {
  return request.post(serverUrl + '/api/' + method, {
    data: body,
    ...(token ? { headers: { Authorization: 'Bearer ' + token } } : {}),
  })
}

async function ok<T>(response: APIResponse, method: string): Promise<T> {
  expect(response.status(), method + ' failed: ' + (await response.text())).toBe(200)
  return (await response.json()) as T
}

async function setSession(context: BrowserContext, token: string): Promise<void> {
  await context.addInitScript(
    ([serverKey, sessionKey, origin, value]) => {
      localStorage.setItem(serverKey, origin)
      localStorage.setItem(sessionKey, value)
    },
    [
      STORAGE_KEYS.SERVER_URL,
      'beecodeai.humanSession:' + new URL(webappUrl).origin,
      webappUrl,
      token,
    ] as const,
  )
}

/**
 * 产品不提供 Computer 转移；本地验收用 SQL 改 owner，构造「超管在成员的 Computer 上」这一选择器场景。
 * 仅测试夹具用，不改产品行为。
 */
async function setComputerOwner(computerId: number, userId: number): Promise<void> {
  const source = process.env.PG17_APP_DATABASE_URL
  const databaseName = process.env.ST5_DATABASE_NAME
  if (!source || !databaseName) throw new Error('Acceptance database environment is required')
  if (!/^beecodeai_test_r[a-z0-9]+$/.test(databaseName))
    throw new Error('Invalid acceptance database name')
  const url = new URL(source)
  await execFileAsync(
    'psql',
    [
      '-v',
      'ON_ERROR_STOP=1',
      '-c',
      'UPDATE "computers" SET "ownerUserId" = ' + userId + ' WHERE "id" = ' + computerId,
    ],
    {
      env: {
        ...process.env,
        PGHOST: url.hostname,
        PGPORT: url.port || '5432',
        PGUSER: decodeURIComponent(url.username),
        PGPASSWORD: decodeURIComponent(url.password),
        PGDATABASE: databaseName,
      },
    },
  )
}

test('Model personalization stays owner-scoped in list, edit and the Agent selector', async ({
  page,
  browser,
  request,
}, testInfo) => {
  test.setTimeout(120_000)
  const adminToken = currentHumanToken()
  const memberEmail = runPrefix + '-model-member@example.test'
  const invite = await ok<{ inviteCode: string }>(
    await post(request, 'user/createInvite', { account: memberEmail }, adminToken),
    'user/createInvite',
  )
  const member = await ok<SessionResult>(
    await post(request, 'auth/completeInvite', {
      account: memberEmail,
      inviteCode: invite.inviteCode,
      displayName: 'ST5 Model Member',
      password: 'member-password',
    }),
    'auth/completeInvite',
  )

  const adminName = runPrefix + ' Admin Model'
  const memberName = runPrefix + ' Member Model'
  const adminModelId = 'st5-admin-model'
  const memberModelId = 'st5-member-model'
  const adminProvider = await ok<{ id: number; ownerUserId: number }>(
    await post(
      request,
      'modelProvider/create',
      {
        name: adminName,
        apiKey: 'admin-key',
        anthropicUrl: 'http://127.0.0.1:31001',
        models: [{ id: adminModelId }],
      },
      adminToken,
    ),
    'modelProvider/create admin',
  )
  const memberProvider = await ok<{ id: number; ownerUserId: number }>(
    await post(
      request,
      'modelProvider/create',
      {
        name: memberName,
        apiKey: 'member-key',
        anthropicUrl: 'http://127.0.0.1:31001',
        models: [{ id: memberModelId }],
      },
      member.token,
    ),
    'modelProvider/create member',
  )
  expect(adminProvider.ownerUserId).not.toBe(memberProvider.ownerUserId)

  // 他人模型 get/update/delete → 403
  expect(
    (await post(request, 'modelProvider/get', { id: adminProvider.id }, member.token)).status(),
  ).toBe(403)
  expect(
    (
      await post(
        request,
        'modelProvider/update',
        { id: adminProvider.id, name: 'hijack' },
        member.token,
      )
    ).status(),
  ).toBe(403)
  expect(
    (await post(request, 'modelProvider/delete', { id: adminProvider.id }, member.token)).status(),
  ).toBe(403)
  // 在自己的 Computer 上选他人模型 → 400（对 Computer-owner 规则的正确负例）
  const memberComputer = await ok<{ computerId: number }>(
    await post(
      request,
      'computer/create',
      { name: runPrefix + '-model-member-computer' },
      member.token,
    ),
    'computer/create member',
  )
  const foreignSelection = await post(
    request,
    'agent/create',
    {
      name: runPrefix + ' foreign agent',
      computerId: memberComputer.computerId,
      runtimeType: 'claude',
      providerId: adminProvider.id,
      modelId: adminModelId,
      modelApi: 'anthropic.messages',
    },
    member.token,
  )
  expect(foreignSelection.status()).toBe(400)

  const memberContext = await browser.newContext({ baseURL: process.env.PLAYWRIGHT_BASE_URL })
  await setSession(memberContext, member.token)
  const memberPage = await memberContext.newPage()

  // #3 他人模型不可见
  await memberPage.goto('/models')
  await expect(memberPage.getByText(memberName, { exact: true })).toBeVisible()
  await expect(memberPage.getByText(adminName, { exact: true })).toHaveCount(0)
  await testInfo.attach('model-member-list', {
    body: await memberPage.screenshot(),
    contentType: 'image/png',
  })

  // #4 他人模型不可用：直接打开他人模型编辑页 → UI 失败态
  await memberPage.goto('/models/' + adminProvider.id + '/edit')
  await expect(memberPage.getByText(/没有访问该模型的权限|加载失败|不存在/)).toBeVisible()
  await testInfo.attach('model-member-foreign-edit', {
    body: await memberPage.screenshot(),
    contentType: 'image/png',
  })

  // #8 超管可见全部 + owner 标签
  await page.goto('/models')
  await expect(page.getByText(adminName, { exact: true })).toBeVisible()
  await expect(
    page.getByRole('button', { name: '打开模型 ' + memberName, exact: true }),
  ).toBeVisible()
  await expect(page.getByText('ST5 Model Member', { exact: true })).toBeVisible()
  await testInfo.attach('model-admin-list', {
    body: await page.screenshot(),
    contentType: 'image/png',
  })

  // #5 Agent 选择器只列目标 Computer owner 的模型
  const computer = await anchorComputer(request)
  const openSelector = async (targetPage: typeof page, label: string, expectedText: string) => {
    await targetPage.goto('/agents/create')
    await targetPage.getByRole('button', { name: '选择电脑' }).click()
    await targetPage.getByRole('button', { name: computer.name, exact: true }).click()
    await targetPage.getByRole('button', { name: '选择编程引擎' }).click()
    const modelOptions = targetPage.waitForResponse(
      (response) => response.url() === webappUrl + '/api/agent/modelOptions',
    )
    await targetPage.getByText('Claude Code', { exact: true }).click()
    await modelOptions
    await targetPage.getByRole('button', { name: '选择模型' }).click()
    const drawer = targetPage.locator('[data-vaul-drawer][data-state="open"]')
    await expect(drawer).toBeVisible()
    // 等抽屉滑到最终位置、内容进入视口再截图，避免截到动画中途
    await expect
      .poll(async () => (await drawer.boundingBox())?.y ?? Number.POSITIVE_INFINITY)
      .toBeLessThan(560)
    const expected = drawer.getByText(expectedText).first()
    await expect(expected).toBeVisible()
    await expected.scrollIntoViewIfNeeded()
    await testInfo.attach(label, { body: await targetPage.screenshot(), contentType: 'image/png' })
  }

  // 非超管成员不能控制他人 Computer（owner+超管规则）：选择后直接失败态，不进模型选择。
  await memberPage.goto('/agents/create')
  await memberPage.getByRole('button', { name: '选择电脑' }).click()
  await memberPage.getByRole('button', { name: computer.name, exact: true }).click()
  await expect(memberPage.getByText(/你没有权限操作该电脑/)).toBeVisible()
  await testInfo.attach('agent-selector-member-on-admin-computer', {
    body: await memberPage.screenshot(),
    contentType: 'image/png',
  })

  // 超管在自己的 Computer 上：只出现自己的模型，不出现成员的
  await openSelector(page, 'agent-selector-admin-on-own-computer', adminName)
  await expect(page.getByRole('button', { name: new RegExp(adminName) })).toBeVisible()
  await expect(page.getByRole('button', { name: new RegExp(memberName) })).toHaveCount(0)

  // #5 ② 超管在成员的 Computer 上：只出现该 owner 的模型，不出现超管自己的
  await setComputerOwner(computer.id, member.user.id)
  try {
    await openSelector(page, 'agent-selector-admin-on-member-computer', memberName)
    await expect(page.getByRole('button', { name: new RegExp(memberName) })).toBeVisible()
    await expect(page.getByRole('button', { name: new RegExp(adminName) })).toHaveCount(0)
  } finally {
    // 锚点 Computer 属于本轮人：转移只为构造场景，用完必须还回去，否则后续用例
    // （首页创建任务入口依赖本轮人的可用智能体）会看到错误归属。
    await setComputerOwner(computer.id, currentHumanUserId())
  }

  await memberContext.close()
})
