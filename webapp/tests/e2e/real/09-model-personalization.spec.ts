import type { APIRequestContext, APIResponse, BrowserContext } from '@playwright/test'
import { STORAGE_KEYS } from '@/constants/config'
import { anchorComputer, currentHumanToken, expect, runPrefix, serverUrl, test } from './fixtures'

type SessionResult = { token: string; user: { id: number; displayName: string } }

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
      'beecodeai.humanSession:' + new URL(serverUrl).origin,
      serverUrl,
      token,
    ] as const,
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
    await post(request, 'user/createInvite', { email: memberEmail }, adminToken),
    'user/createInvite',
  )
  const member = await ok<SessionResult>(
    await post(request, 'auth/completeInvite', {
      email: memberEmail,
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
  const openSelector = async (targetPage: typeof page, label: string) => {
    await targetPage.goto('/agents/create')
    await targetPage.getByRole('button', { name: '选择 Computer' }).click()
    await targetPage.getByRole('button', { name: computer.name, exact: true }).click()
    await targetPage.getByRole('button', { name: '选择 Runtime' }).click()
    const modelOptions = targetPage.waitForResponse(
      (response) => response.url() === serverUrl + '/api/agent/modelOptions',
    )
    await targetPage.getByText('Claude Code', { exact: true }).click()
    await modelOptions
    await targetPage.getByRole('button', { name: '选择模型' }).click()
    const drawer = targetPage.locator('[data-vaul-drawer][data-state="open"]')
    await expect(drawer).toBeVisible()
    await expect
      .poll(async () => (await drawer.boundingBox())?.y ?? Number.POSITIVE_INFINITY)
      .toBeLessThan(650)
    await testInfo.attach(label, { body: await targetPage.screenshot(), contentType: 'image/png' })
  }

  // 非超管成员在管理员 Computer 上：provider 列表为空，只留内置模型
  await openSelector(memberPage, 'agent-selector-member-on-admin-computer')
  await expect(memberPage.getByText('暂无兼容的自配模型', { exact: true })).toBeVisible()
  await expect(memberPage.getByRole('button', { name: new RegExp(adminName) })).toHaveCount(0)
  await expect(memberPage.getByRole('button', { name: new RegExp(memberName) })).toHaveCount(0)

  // 超管在管理员 Computer 上：只出现该 owner 的模型，不出现成员的
  await openSelector(page, 'agent-selector-admin-on-own-computer')
  await expect(page.getByRole('button', { name: new RegExp(adminName) })).toBeVisible()
  await expect(page.getByRole('button', { name: new RegExp(memberName) })).toHaveCount(0)

  await memberContext.close()
})
