import type { APIRequestContext, APIResponse, Browser } from '@playwright/test'
import { STORAGE_KEYS } from '@/constants/config'
import {
  createTeam,
  currentHumanToken,
  expect,
  expectMutation,
  humanAccount,
  postRpc,
  runPrefix,
  serverUrl,
  test,
  webappUrl,
} from './fixtures'

type SessionResult = { token: string; user: { id: number; displayName: string } }

const shots = 'test-results/audit-log-43762'

async function expectOk<T>(response: APIResponse, method: string): Promise<T> {
  expect(response.status(), `${method} failed: ${await response.text()}`).toBe(200)
  return (await response.json()) as T
}

async function createMember(request: APIRequestContext, suffix: string): Promise<SessionResult> {
  const account = `${runPrefix}-audit-${suffix}@example.test`
  const password = 'member-password'
  const invite = await expectOk<{ inviteCode: string }>(
    await postRpc(request, 'user/createInvite', { account }),
    'user/createInvite',
  )
  return expectOk<SessionResult>(
    await request.post(`${serverUrl}/api/auth/completeInvite`, {
      data: { account, inviteCode: invite.inviteCode, displayName: `Audit ${suffix}`, password },
    }),
    'auth/completeInvite',
  )
}

async function openWithSession(browser: Browser, token: string) {
  const context = await browser.newContext()
  await context.addInitScript(
    ([serverKey, sessionKey, origin, sessionToken]) => {
      localStorage.setItem(serverKey as string, origin as string)
      localStorage.setItem(sessionKey as string, sessionToken as string)
    },
    [
      STORAGE_KEYS.SERVER_URL,
      `beecodeai.humanSession:${new URL(webappUrl).origin}`,
      webappUrl,
      token,
    ] as const,
  )
  return { context, page: await context.newPage() }
}

test('audit log: superadmin list/filter/detail, member denied', async ({
  browser,
  request,
  page,
}) => {
  test.setTimeout(90_000)
  // 造审计数据：一条成功的 repo/create + 一条失败的 auth/login
  const team = await createTeam(request, 'Audit Team')
  const repoName = `${runPrefix}-audit-ui-${Date.now()}`
  await expectOk(
    await postRpc(request, 'repo/create', {
      teamId: team.id,
      name: repoName,
      repoType: 'git',
      gitUrl: `https://example.test/${repoName}.git`,
    }),
    'repo/create',
  )
  await request.post(`${serverUrl}/api/auth/login`, {
    data: { account: humanAccount, password: 'definitely-wrong-password' },
  })
  expect(currentHumanToken()).toBeTruthy()

  // 1) 超管从「我的」进入，看到入口与列表
  await page.goto('/home?tab=profile')
  await expect(page.getByText('系统管理', { exact: true })).toBeVisible()
  await page.getByText('系统管理', { exact: true }).click()
  await expect(page).toHaveURL(/\/admin$/)
  await expect(page.getByText('审计日志', { exact: true })).toBeVisible()
  await page.getByText('审计日志', { exact: true }).click()
  await expect(page).toHaveURL(/\/audit$/)
  const auditList = page.getByTestId('audit-list')
  await expect(auditList.getByText('repo/create', { exact: true }).first()).toBeVisible({
    timeout: 15000,
  })
  await expect(auditList.getByText('auth/login', { exact: true }).first()).toBeVisible()
  await page.screenshot({ path: `${shots}/01-list.png` })

  // 2) 结果筛选：只看失败；重置回全部
  await page.getByRole('button', { name: '筛选' }).click()
  await page.getByRole('button', { name: '失败', exact: true }).click()
  // 应用筛选会重新拉列表；等这次请求回来再断言，避免数据量大时被固定等待时间卡住
  await expectMutation(page, 'audit/list', async () => {
    await page.getByRole('button', { name: '应用' }).click()
  })
  await expect(auditList.getByText('auth/login', { exact: true }).first()).toBeVisible()
  await expect(auditList.getByText('成功', { exact: true })).toHaveCount(0)
  await page.screenshot({ path: `${shots}/02-filter-failure.png` })

  await page.getByRole('button', { name: '筛选' }).click()
  await page.getByRole('button', { name: '重置' }).click()
  await expectMutation(page, 'audit/list', async () => {
    await page.getByRole('button', { name: '应用' }).click()
  })
  await expect(auditList.getByText('repo/create', { exact: true }).first()).toBeVisible()

  // 3) 动作筛选（分组单选 + 可搜索）到一条没有记录的动作 → 筛选无结果
  await page.getByRole('button', { name: '筛选' }).click()
  await page.getByRole('button', { name: '全部动作' }).click()
  const actionSearch = page.getByPlaceholder('搜索方法名')
  await actionSearch.fill('search/rebuild')
  await expect(actionSearch).toHaveValue('search/rebuild')
  await expect(page.getByText('系统运维', { exact: true })).toBeVisible()
  await expect(page.getByText('search/rebuild', { exact: true })).toBeVisible()
  // 分组标题只在动作选择器里出现；搜索其他域应无残留分组
  await expect(page.getByText('账号与认证', { exact: true })).toHaveCount(0)
  await page.screenshot({ path: `${shots}/03-action-search.png` })
  await page.getByText('search/rebuild', { exact: true }).click()
  await expectMutation(page, 'audit/list', async () => {
    await page.getByRole('button', { name: '应用' }).click()
  })
  await expect(page.getByText('没有符合条件的记录')).toBeVisible()
  await page.screenshot({ path: `${shots}/03-no-result.png` })
  await expectMutation(page, 'audit/list', async () => {
    await page.getByRole('button', { name: '清空筛选' }).click()
  })
  await expect(auditList.getByText('repo/create', { exact: true }).first()).toBeVisible()

  // 4) 详情：成功行的变更内容
  await auditList.getByText('repo/create', { exact: true }).first().click()
  await expect(page.getByText('审计详情')).toBeVisible()
  await expect(page.getByText('变更内容')).toBeVisible()
  await page.waitForTimeout(500)
  await page.screenshot({ path: `${shots}/04-detail-success.png` })
  await page.keyboard.press('Escape')
  await expect(page.getByText('审计详情')).toHaveCount(0)

  // 5) 详情：失败行的 errorCode + errorMessage
  await auditList.getByText('auth/login', { exact: true }).first().click()
  await expect(page.getByText('审计详情')).toBeVisible()
  await expect(page.getByText('错误码')).toBeVisible()
  await expect(page.getByText('PasswordIncorrect')).toBeVisible()
  await page.waitForTimeout(500)
  await page.screenshot({ path: `${shots}/05-detail-failure.png` })

  // 6) 非超管：无入口，直达 /audit 无权限
  const member = await createMember(request, 'ui')
  const view = await openWithSession(browser, member.token)
  try {
    await view.page.goto('/home?tab=profile')
    await expect(view.page.getByText('审计日志', { exact: true })).toHaveCount(0)
    await view.page.goto('/audit')
    await expect(view.page.getByText('你没有权限查看审计日志')).toBeVisible()
    await view.page.screenshot({ path: `${shots}/06-member-denied.png` })
  } finally {
    await view.context.close()
  }
})
