import { expect, test } from './fixtures'

test.beforeEach(async ({ page }) => {
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/reset`)
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/task-session`)
})

test('Task converges from the central HTTP cursor snapshot after a lost notification and APP restart', async ({
  page,
}) => {
  const serverUrl = process.env.PLAYWRIGHT_SERVER_URL!
  await page.goto('/')
  await page.evaluate(() => history.pushState({}, '', '/home/tasks/task-git'))
  await page.evaluate(() => window.dispatchEvent(new PopStateEvent('popstate')))
  await expect(page.getByTestId('virtuoso-item-list').getByText('central event one')).toBeVisible()
  await page.request.post(`${serverUrl}/__test/advance-task`)
  await page.goto('/')
  await page.evaluate(() => history.pushState({}, '', '/home/tasks/task-git'))
  await page.evaluate(() => window.dispatchEvent(new PopStateEvent('popstate')))
  await expect(page.getByTestId('virtuoso-item-list').getByText('central event two')).toBeVisible()
  await expect(page.getByText('untrusted notification body')).toHaveCount(0)

  const requests = (await (
    await page.request.get(`${serverUrl}/__test/requests`)
  ).json()) as Array<{
    path: string
    body: Record<string, unknown>
  }>
  expect(
    requests
      .filter((request) => request.path === '/api/task/getEvents')
      .map((request) => request.body),
  ).toContainEqual({ taskId: 'task-git', afterEventId: 0 })
})

test('Git permits cross-Computer membership while localPath rejects it without mutation', async ({
  page,
}) => {
  const serverUrl = process.env.PLAYWRIGHT_SERVER_URL!
  await page.goto('/')
  await page.evaluate(() => history.pushState({}, '', '/home/tasks/task-git'))
  await page.evaluate(() => window.dispatchEvent(new PopStateEvent('popstate')))
  await page.getByRole('button', { name: '智能体' }).click()
  await page.getByRole('button', { name: '添加 agent-b' }).click()
  await expect(page.getByRole('button', { name: /agent-b/ }).first()).toBeVisible()

  await page.goto('/')
  await page.evaluate(() => history.pushState({}, '', '/home/tasks/task-local'))
  await page.evaluate(() => window.dispatchEvent(new PopStateEvent('popstate')))
  await page.getByRole('button', { name: '智能体' }).click()
  await page.getByRole('button', { name: '添加 agent-b' }).click()
  await expect(page.getByText(/does not belong to Repo Computer/)).toBeVisible()

  const requests = (await (
    await page.request.get(`${serverUrl}/__test/requests`)
  ).json()) as Array<{
    path: string
    body: Record<string, unknown>
  }>
  expect(
    requests.filter(
      (request) => request.path === '/api/task/updateAgents' && request.body.id === 'task-git',
    ),
  ).toEqual([
    expect.objectContaining({
      body: {
        id: 'task-git',
        changes: [{ action: 'assign_agent', agentId: 'agent-b' }],
        authorId: 'boss',
        authorType: 'human',
      },
    }),
  ])
  expect(
    requests.filter(
      (request) => request.path === '/api/task/updateAgents' && request.body.id === 'task-local',
    ),
  ).toHaveLength(0)
})
