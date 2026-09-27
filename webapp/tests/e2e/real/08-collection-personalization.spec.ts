import type { APIRequestContext, APIResponse } from '@playwright/test'
import { STORAGE_KEYS } from '@/constants/config'
import { currentHumanToken, expect, postRpc, runPrefix, serverUrl, test } from './fixtures'

type SessionResult = { token: string; user: { id: number; displayName: string } }

async function expectOk<T>(response: APIResponse, method: string): Promise<T> {
  expect(response.status(), `${method} failed: ${await response.text()}`).toBe(200)
  return (await response.json()) as T
}

async function createMember(request: APIRequestContext): Promise<SessionResult> {
  const email = `${runPrefix}-collection-member@example.test`
  const password = 'member-password'
  const invite = await expectOk<{ inviteCode: string }>(
    await postRpc(request, 'user/createInvite', { email }),
    'user/createInvite',
  )
  return expectOk<SessionResult>(
    await request.post(`${serverUrl}/api/auth/completeInvite`, {
      data: { email, inviteCode: invite.inviteCode, displayName: 'Collection Member', password },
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

test('collections are personal: members only see their own and get 403 for foreign ids', async ({
  browser,
  request,
  page,
}) => {
  const adminToken = currentHumanToken()
  expect(adminToken).toBeTruthy()

  const name = `${runPrefix} personal list`
  const created = await postRpc(request, 'collection/create', { name })
  expect(created.status(), await created.text()).toBe(200)
  const collection = (await created.json()) as { id: number }

  const member = await createMember(request)

  // API：他人清单不可见；访问他人存在的 id 得 403；不存在的 id 得 404。
  const memberList = await memberPost(request, member.token, 'collection/list')
  expect(memberList.status(), await memberList.text()).toBe(200)
  expect(((await memberList.json()) as { items: Array<{ id: number }> }).items).toEqual([])

  const denied = await memberPost(request, member.token, 'collection/get', { id: collection.id })
  expect(denied.status(), await denied.text()).toBe(403)

  const missing = await memberPost(request, member.token, 'collection/get', { id: 999999 })
  expect(missing.status(), await missing.text()).toBe(404)

  // UI：本人切换器里能看到自己的清单；他人切换器里看不到。
  await page.goto('/home')
  await page.getByRole('button', { name: /我的任务|全部任务/ }).click()
  await expect(page.getByText(name, { exact: true }).first()).toBeVisible()

  const memberContext = await browser.newContext()
  try {
    await memberContext.addInitScript(
      ([serverKey, sessionKey, origin, sessionToken]) => {
        localStorage.setItem(serverKey, origin)
        localStorage.setItem(sessionKey, sessionToken)
      },
      [
        STORAGE_KEYS.SERVER_URL,
        `beecodeai.humanSession:${new URL(serverUrl).origin}`,
        serverUrl,
        member.token,
      ] as const,
    )
    const memberPage = await memberContext.newPage()
    await memberPage.goto('/home')
    await memberPage.getByRole('button', { name: /我的任务|全部任务/ }).click()
    await expect(memberPage.getByText(name, { exact: true })).toHaveCount(0)
  } finally {
    await memberContext.close()
  }
})
