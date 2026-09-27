import type { APIRequestContext, APIResponse, Browser } from '@playwright/test'
import { STORAGE_KEYS } from '@/constants/config'
import { currentHumanToken, expect, postRpc, runPrefix, serverUrl, test } from './fixtures'

type SessionResult = { token: string; user: { id: number; displayName: string } }

const shots = 'test-results/repo-visibility-43678'

async function expectOk<T>(response: APIResponse, method: string): Promise<T> {
  expect(response.status(), `${method} failed: ${await response.text()}`).toBe(200)
  return (await response.json()) as T
}

async function createMember(request: APIRequestContext, suffix: string): Promise<SessionResult> {
  const email = `${runPrefix}-vis-${suffix}@example.test`
  const password = 'member-password'
  const invite = await expectOk<{ inviteCode: string }>(
    await postRpc(request, 'user/createInvite', { email }),
    'user/createInvite',
  )
  return expectOk<SessionResult>(
    await request.post(`${serverUrl}/api/auth/completeInvite`, {
      data: { email, inviteCode: invite.inviteCode, displayName: `Visibility ${suffix}`, password },
    }),
    'auth/completeInvite',
  )
}

function memberPost(
  request: APIRequestContext,
  token: string,
  method: string,
  data: Record<string, unknown> = {},
) {
  return request.post(`${serverUrl}/api/${method}`, {
    data,
    headers: { Authorization: `Bearer ${token}` },
  })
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
      `beecodeai.humanSession:${new URL(serverUrl).origin}`,
      serverUrl,
      token,
    ] as const,
  )
  return { context, page: await context.newPage() }
}

test('repo visibility switch, read-only member, and stranger 403', async ({
  browser,
  request,
  page,
}) => {
  const adminToken = currentHumanToken()
  expect(adminToken).toBeTruthy()
  const repoName = `${runPrefix} visibility`

  const created = await expectOk<{ id: number }>(
    await postRpc(request, 'repo/create', { name: repoName, repoType: 'empty' }),
    'repo/create',
  )
  const repoId = created.id

  const member = await createMember(request, 'member')
  const stranger = await createMember(request, 'stranger')
  await expectOk(
    await postRpc(request, 'repo/addMember', { repoId, userId: member.user.id }),
    'repo/addMember',
  )

  await page.goto(`/repos/${repoId}`)
  await expect(page.getByText('团队可见', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '更改' })).toBeVisible()
  await expect(page.getByText(/位用户/)).toBeVisible()
  await page.screenshot({ path: `${shots}/01-detail-internal.png` })

  await page.getByRole('button', { name: '更改' }).click()
  await expect(page.getByRole('heading', { name: '改为仅成员' })).toBeVisible()
  await expect(page.getByRole('button', { name: '确认改为仅成员' })).toBeInViewport()
  await page.waitForTimeout(400)
  await page.screenshot({ path: `${shots}/02-confirm-drawer.png` })

  const switched = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/repo/setVisibility`,
  )
  await page.getByRole('button', { name: '确认改为仅成员' }).click()
  expect((await switched).status(), 'repo/setVisibility').toBe(200)
  await expect(page.getByText('仅成员', { exact: true }).first()).toBeVisible()
  await expect(page.getByRole('button', { name: '更改' })).toBeVisible()
  await expect(page.getByText(/位用户/)).toBeVisible()
  await page.screenshot({ path: `${shots}/03-detail-private.png` })

  expect((await memberPost(request, member.token, 'repo/get', { id: repoId })).status()).toBe(200)
  expect((await memberPost(request, stranger.token, 'repo/get', { id: repoId })).status()).toBe(403)
  const strangerList = await memberPost(request, stranger.token, 'repo/list')
  const strangerItems = ((await strangerList.json()) as { items: Array<{ id: number }> }).items
  expect(strangerItems.some((row) => row.id === repoId)).toBe(false)

  const memberView = await openWithSession(browser, member.token)
  try {
    await memberView.page.goto(`/repos/${repoId}`)
    await expect(memberView.page.getByText('仅成员', { exact: true }).first()).toBeVisible()
    await expect(memberView.page.getByRole('button', { name: '更改' })).toHaveCount(0)
    await expect(memberView.page.getByText(/位用户/)).toBeVisible()
    await memberView.page.screenshot({ path: `${shots}/04-member-readonly.png` })
  } finally {
    await memberView.context.close()
  }

  const strangerView = await openWithSession(browser, stranger.token)
  try {
    await strangerView.page.goto(`/repos/${repoId}`)
    await expect(
      strangerView.page.getByText('你没有访问这个代码库的权限', { exact: true }),
    ).toBeVisible()
    await strangerView.page.screenshot({ path: `${shots}/05-403.png` })
  } finally {
    await strangerView.context.close()
  }

  await page.goto('/repos')
  await expect(page.getByText(repoName, { exact: true })).toBeVisible()
  await expect(page.getByText('仅成员', { exact: true }).first()).toBeVisible()
  await page.screenshot({ path: `${shots}/06-list-badge.png` })

  // 8. 反向确认 private -> internal
  await page.goto(`/repos/${repoId}`)
  await expect(page.getByText('仅成员', { exact: true }).first()).toBeVisible()
  await page.getByRole('button', { name: '更改' }).click()
  await expect(page.getByRole('heading', { name: '改为团队可见' })).toBeVisible()
  await expect(page.getByRole('button', { name: '确认改为团队可见' })).toBeInViewport()
  await page.waitForTimeout(400)
  await page.screenshot({ path: `${shots}/07-confirm-reverse.png` })
  const backToInternal = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/repo/setVisibility`,
  )
  await page.getByRole('button', { name: '确认改为团队可见' }).click()
  expect((await backToInternal).status(), 'repo/setVisibility reverse').toBe(200)
  await expect(page.getByText('团队可见', { exact: true }).first()).toBeVisible()

  // 9. 失败态：拦截 setVisibility 返回 500，面板内可见错误
  await page.route(`${serverUrl}/api/repo/setVisibility`, (route) =>
    route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ code: 'InternalError', message: 'boom' }),
    }),
  )
  await page.getByRole('button', { name: '更改' }).click()
  await expect(page.getByRole('heading', { name: '改为仅成员' })).toBeVisible()
  await page.getByRole('button', { name: '确认改为仅成员' }).click()
  await expect(page.getByText('操作失败，请重试')).toBeVisible()
  await page.screenshot({ path: `${shots}/08-failure.png` })
  await page.unroute(`${serverUrl}/api/repo/setVisibility`)
})
