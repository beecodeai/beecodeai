import { closeSync, ftruncateSync, openSync } from 'node:fs'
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
  await page.evaluate(() => history.pushState({}, '', '/home/tasks/31'))
  await page.evaluate(() => window.dispatchEvent(new PopStateEvent('popstate')))
  await expect(page.getByTestId('task-event-list').getByText('central event one')).toBeVisible()
  await page.request.post(`${serverUrl}/__test/advance-task`)
  await page.goto('/')
  await page.evaluate(() => history.pushState({}, '', '/home/tasks/31'))
  await page.evaluate(() => window.dispatchEvent(new PopStateEvent('popstate')))
  await expect(page.getByTestId('task-event-list').getByText('central event two')).toBeVisible()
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
  ).toContainEqual({ taskId: 31, afterEventId: 0, throughEventId: 1, limit: 50 })
})

test('Workfile preview reads live text, images, and unavailable state through Server', async ({
  page,
}) => {
  const serverUrl = process.env.PLAYWRIGHT_SERVER_URL!
  const expectedImage = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  )
  let resolveImageResponse: (() => void) | undefined
  let rejectImageResponse: ((error: unknown) => void) | undefined
  const imageResponsePromise = new Promise<void>((resolve, reject) => {
    resolveImageResponse = resolve
    rejectImageResponse = reject
  })
  await page.route('**/api/workfile/2/902.png*', async (route) => {
    try {
      const url = new URL(route.request().url())
      expect(url.pathname).toBe('/api/workfile/2/902.png')
      expect(url.searchParams.get('accessToken')).toMatch(/^fake-file-access-\d+$/u)
      const response = await route.fetch()
      const body = await response.body()
      expect(response.status()).toBe(200)
      expect(response.headers()['content-type']).toBe('image/png')
      expect(response.headers()['content-length']).toBe('68')
      expect(body).toEqual(expectedImage)
      await route.fulfill({ response, body })
      resolveImageResponse?.()
    } catch (error) {
      rejectImageResponse?.(error)
      await route.abort()
    }
  })
  await page.goto('/')
  await page.evaluate(() => history.pushState({}, '', '/home/tasks/31'))
  await page.evaluate(() => window.dispatchEvent(new PopStateEvent('popstate')))
  const eventList = page.getByTestId('task-event-list')
  const preview = page.getByRole('region', { name: '附件预览' })
  await imageResponsePromise
  await expect(eventList.getByRole('button', { name: '实时截图' })).toBeVisible()
  await expect(eventList.getByText('文件加载中…')).toHaveCount(0)
  await expect(eventList.getByText('无法预览此图片')).toHaveCount(1)

  await eventList.getByRole('link', { name: '实时报告' }).click()
  await expect(preview).toContainText('第一版内容')
  await page.getByRole('button', { name: '关闭预览' }).click()

  await page.request.post(`${serverUrl}/__test/advance-task`)
  await eventList.getByRole('link', { name: '实时报告' }).click()
  await expect(preview).toContainText('第二版内容')
  await page.getByRole('button', { name: '关闭预览' }).click()

  await eventList.getByRole('button', { name: '实时截图' }).click()
  await expect(preview.getByAltText('实时截图')).toBeVisible()
  await page.getByRole('button', { name: '关闭预览' }).click()

  await expect(page.getByText('无法预览此图片')).toBeVisible()
})

test('Task agent sheet mentions non-members without exposing membership mutation', async ({
  page,
}) => {
  const serverUrl = process.env.PLAYWRIGHT_SERVER_URL!
  await page.goto('/')
  await page.evaluate(() => history.pushState({}, '', '/home/tasks/31'))
  await page.evaluate(() => window.dispatchEvent(new PopStateEvent('popstate')))
  await page.getByRole('button', { name: '@ 成员' }).click()

  await expect(page.getByRole('button', { name: '添加 Agent B' })).toHaveCount(0)
  await page.getByRole('button', { name: '引用 Agent B' }).click()
  await expect(page.getByText('@Agent B', { exact: true })).toBeVisible()

  const requests = (await (
    await page.request.get(`${serverUrl}/__test/requests`)
  ).json()) as Array<{
    path: string
  }>
  expect(requests.filter((request) => request.path === '/api/comment/create')).toHaveLength(0)
})

test('opens the large-file confirm for an attachment over 10 MiB on the task page', async ({
  page,
}, testInfo) => {
  const oversizedPath = testInfo.outputPath('oversized.bin')
  const handle = openSync(oversizedPath, 'w')
  ftruncateSync(handle, 10 * 1024 * 1024 + 1)
  closeSync(handle)
  const uploads: string[] = []
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/attachment/upload') uploads.push(request.url())
  })

  await page.goto('/')
  await page.evaluate(() => history.pushState({}, '', '/home/tasks/31'))
  await page.evaluate(() => window.dispatchEvent(new PopStateEvent('popstate')))
  await page.locator('input[type="file"]').nth(1).setInputFiles(oversizedPath)

  await expect(page.getByText('上传大文件')).toBeVisible()
  await expect(page.getByText('oversized.bin')).toBeVisible()
  expect(uploads).toEqual([])
  await page.getByRole('button', { name: '取消' }).click()
})

test('cross-task source tag on a folded process row expands first, then navigates from the card', async ({
  page,
}) => {
  const serverUrl = process.env.PLAYWRIGHT_SERVER_URL!
  await page.request.post(`${serverUrl}/__test/cross-task-comment`)
  await page.goto('/')
  await page.evaluate(() => history.pushState({}, '', '/home/tasks/31'))
  await page.evaluate(() => window.dispatchEvent(new PopStateEvent('popstate')))

  const eventList = page.getByTestId('task-event-list')
  // 跨任务评论是倒数第二条：折成两行，来源标签在元数据行上。
  const foldedRow = eventList
    .locator('button[aria-label^="展开 "]')
    .filter({ hasText: '跨任务回复内容' })
  await expect(foldedRow).toBeVisible()
  // 折叠行只展示来源，没有二级动作。
  await expect(foldedRow).toContainText('#32')
  await expect(foldedRow.getByRole('button', { name: /#32/ })).toHaveCount(0)

  // 点整行先展开全文，展开后的卡片里才可点来源跳转。
  await foldedRow.click()
  const sourceTag = eventList.getByRole('button', { name: /#32$/ })
  await expect(sourceTag).toBeVisible()
  await sourceTag.click()

  // 必须落在来源任务详情页，而不是被 catch-all 重定向回首页
  await expect(page).toHaveURL(/\/home\/tasks\/32$/)
  await expect(eventList.getByText('central event one')).toBeVisible()
})

test('展开末条多屏评论保留阅读位置，从末尾收起后仍可见同一张卡片', async ({ page }) => {
  await page.route('**/api/task/getEvents', async (route) => {
    const response = await route.fetch()
    const body = await response.json()
    const last = body.items.at(-1)
    Object.assign(last, {
      authorType: 'agent',
      authorId: 12,
      authorTaskId: 31,
      content: Array.from(
        { length: 120 },
        (_, i) => `第 ${i + 1} 段。检查展开前后的阅读位置。`,
      ).join('\n\n'),
    })
    await route.fulfill({ response, json: body })
  })
  await page.goto('/')
  await page.evaluate(() => {
    history.pushState({}, '', '/home/tasks/31')
    window.dispatchEvent(new PopStateEvent('popstate'))
  })
  const list = page.getByTestId('task-event-list')
  const expand = list.getByRole('button', { name: '展开全文' })
  const collapse = list.getByRole('button', { name: '收起' })
  const start = list.getByText('第 1 段。检查展开前后的阅读位置。', { exact: true })
  await expect(expand).toBeInViewport()
  const top = await start.evaluate((el) => el.getBoundingClientRect().top)
  await expand.click()
  await expect(collapse).toBeAttached()
  await expect
    .poll(async () =>
      Math.abs((await start.evaluate((el) => el.getBoundingClientRect().top)) - top),
    )
    .toBeLessThan(2)
  await collapse.click()
  await expect(expand).toBeInViewport()
})
