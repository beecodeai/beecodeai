import type { APIRequestContext, APIResponse, Browser } from '@playwright/test'
import { STORAGE_KEYS } from '@/constants/config'
import {
  currentHumanToken,
  expect,
  postRpc,
  runPrefix,
  serverUrl,
  test,
  webappUrl,
} from './fixtures'

type SessionResult = { token: string; user: { id: number; displayName: string } }

const shots = 'test-results/repo-access-43700'

async function expectOk<T>(response: APIResponse, method: string): Promise<T> {
  expect(response.status(), `${method} failed: ${await response.text()}`).toBe(200)
  return (await response.json()) as T
}

async function createMember(request: APIRequestContext, suffix: string): Promise<SessionResult> {
  const account = `${runPrefix}-access-${suffix}@example.test`
  const password = 'member-password'
  const invite = await expectOk<{ inviteCode: string }>(
    await postRpc(request, 'user/createInvite', { account }),
    'user/createInvite',
  )
  return expectOk<SessionResult>(
    await request.post(`${serverUrl}/api/auth/completeInvite`, {
      data: { account, inviteCode: invite.inviteCode, displayName: `Access ${suffix}`, password },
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
      `beecodeai.humanSession:${new URL(webappUrl).origin}`,
      webappUrl,
      token,
    ] as const,
  )
  return { context, page: await context.newPage() }
}

test('repo member access: member 200, non-member 403, no visibility UI', async ({
  browser,
  request,
  page,
}) => {
  const adminToken = currentHumanToken()
  expect(adminToken).toBeTruthy()
  const repoName = `${runPrefix} access`

  const teamName = `${runPrefix} team`
  const team = await expectOk<{ id: number }>(
    await postRpc(request, 'team/create', { name: teamName }),
    'team/create',
  )
  const created = await expectOk<{ id: number }>(
    await postRpc(request, 'repo/create', {
      teamId: team.id,
      name: repoName,
      repoType: 'git',
      gitUrl: `https://example.test/${repoName}.git`,
    }),
    'repo/create',
  )
  const repoId = created.id

  const member = await createMember(request, 'member')
  const stranger = await createMember(request, 'stranger')
  await expectOk(
    await postRpc(request, 'team/addMember', { teamId: team.id, userId: member.user.id }),
    'team/addMember',
  )

  // 成员可读；非成员 by-id 403、列表不含
  expect((await memberPost(request, member.token, 'repo/get', { id: repoId })).status()).toBe(200)
  expect((await memberPost(request, stranger.token, 'repo/get', { id: repoId })).status()).toBe(403)
  const strangerList = await memberPost(request, stranger.token, 'repo/list')
  const strangerItems = ((await strangerList.json()) as { items: Array<{ id: number }> }).items
  expect(strangerItems.some((row) => row.id === repoId)).toBe(false)

  // 详情页不再有可见性 UI：代码库归属团队，成员就是团队成员
  await page.goto(`/repos/${repoId}`)
  const teamRow = page.getByText('归属团队', { exact: true }).locator('..')
  await expect(teamRow).toBeVisible()
  await expect(teamRow.getByText(teamName, { exact: true })).toBeVisible()
  await expect(page.getByText('可见性', { exact: true })).toHaveCount(0)
  await expect(page.getByText('仅成员', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '更改' })).toHaveCount(0)
  await page.screenshot({ path: `${shots}/01-admin-detail.png` })

  const memberView = await openWithSession(browser, member.token)
  try {
    await memberView.page.goto(`/repos/${repoId}`)
    await expect(
      memberView.page.getByText('归属团队', { exact: true }).locator('..').getByText(teamName, {
        exact: true,
      }),
    ).toBeVisible()
    await expect(memberView.page.getByRole('button', { name: '更改' })).toHaveCount(0)
    await memberView.page.screenshot({ path: `${shots}/02-member-detail.png` })
  } finally {
    await memberView.context.close()
  }

  const strangerView = await openWithSession(browser, stranger.token)
  try {
    await strangerView.page.goto(`/repos/${repoId}`)
    await expect(
      strangerView.page.getByText('你没有访问这个代码库的权限', { exact: true }),
    ).toBeVisible()
    await strangerView.page.screenshot({ path: `${shots}/03-stranger-403.png` })
  } finally {
    await strangerView.context.close()
  }

  await page.goto('/repos')
  await expect(page.getByText(repoName, { exact: true })).toBeVisible()
  await expect(page.getByText('仅成员', { exact: true })).toHaveCount(0)
  await page.screenshot({ path: `${shots}/04-list.png` })
})
