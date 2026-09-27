import { expect, test } from './fixtures'

const serverUrl = process.env.PLAYWRIGHT_SERVER_URL!

test.beforeEach(async ({ request }) => {
  await request.post(`${serverUrl}/__test/reset`)
  await request.post(`${serverUrl}/__test/task-search`)
  await request.post(`${serverUrl}/__test/reset-requests`)
})

test('searches explicitly, loads more, changes scope and returns from Task detail', async ({
  page,
  request,
}) => {
  await page.goto('/home')
  await page.getByRole('button', { name: '搜索任务' }).click()
  await expect(page).toHaveURL(/\/home\/search$/)
  await expect(page.getByRole('button', { name: '我的任务 不限时间' })).toBeVisible()
  const results = page.getByTestId('task-search-results')

  await page.getByPlaceholder('搜索任务和事件').fill('中文')
  let requests = await request
    .get(`${serverUrl}/__test/requests`)
    .then((response) => response.json())
  expect(requests.filter((entry: { path: string }) => entry.path === '/api/task/search')).toEqual(
    [],
  )

  await page.getByRole('button', { name: '搜索', exact: true }).click()
  await expect(
    results.getByRole('button', { name: '打开任务 搜索结果任务 1', exact: true }),
  ).toBeVisible()
  await expect(page.locator('mark').first()).toHaveText('中文')
  requests = await request.get(`${serverUrl}/__test/requests`).then((response) => response.json())
  expect(
    requests.filter((entry: { path: string }) => entry.path === '/api/task/search').at(-1)?.body,
  ).toEqual({
    query: '中文',
    repoIds: [71, 72],
  })

  await page.getByRole('button', { name: '加载更多' }).click()
  await expect(
    results.getByRole('button', { name: '打开任务 搜索结果任务 11', exact: true }),
  ).toBeVisible()

  await results.evaluate((element) => {
    element.scrollTop = 360
    element.dispatchEvent(new Event('scroll'))
  })
  await results.getByRole('button', { name: '打开任务 搜索结果任务 8', exact: true }).click()
  await expect(page).toHaveURL(/\/home\/tasks\/7108$/)
  await page.getByRole('button', { name: '返回任务列表' }).click()
  await expect(page).toHaveURL(/\/home\/search$/)
  await expect.poll(() => results.evaluate((element) => element.scrollTop)).toBeGreaterThan(300)

  await page.getByRole('button', { name: '我的任务 不限时间' }).click()
  await expect(page.getByRole('heading', { name: '筛选搜索' })).toBeVisible()
  await expect(page.locator('button button')).toHaveCount(0)
  await expect(page.getByPlaceholder('搜索代码库')).toHaveCount(0)
  await page.getByRole('button', { name: '按代码库', exact: true }).click()
  const beeCodeAiRepo = page.getByRole('button', { name: 'BeeCodeAI' })
  await expect(beeCodeAiRepo).toHaveAttribute('aria-pressed', 'true')
  await beeCodeAiRepo.click()
  await expect(beeCodeAiRepo).toHaveAttribute('aria-pressed', 'false')
  await page.getByRole('button', { name: '近 7 天' }).click()
  await page.getByRole('button', { name: '应用筛选' }).click()
  await expect(
    results.getByRole('button', { name: '打开任务 搜索结果任务 11', exact: true }),
  ).toBeVisible()
  await expect(page.getByRole('button', { name: /1 个代码库.*近 7 天/ })).toBeVisible()
  requests = await request.get(`${serverUrl}/__test/requests`).then((response) => response.json())
  const filteredRequest = requests
    .filter((entry: { path: string }) => entry.path === '/api/task/search')
    .at(-1)?.body
  expect(filteredRequest.repoIds).toEqual([72])
  expect(filteredRequest.createdAtFrom).toEqual(expect.any(Number))
  expect(filteredRequest.createdAtTo).toEqual(expect.any(Number))
  expect(filteredRequest.createdAtTo - filteredRequest.createdAtFrom).toBe(
    7 * 24 * 60 * 60 * 1000 - 1,
  )

  await results.getByRole('button', { name: '打开任务 搜索结果任务 11', exact: true }).click()
  await expect(page).toHaveURL(/\/home\/tasks\/7111$/)
  await page.getByRole('button', { name: '返回任务列表' }).click()
  await expect(page).toHaveURL(/\/home\/search$/)
  await expect(page.getByPlaceholder('搜索任务和事件')).toHaveValue('中文')
  await expect(
    results.getByRole('button', { name: '打开任务 搜索结果任务 11', exact: true }),
  ).toBeVisible()

  await page.getByRole('button', { name: '返回任务列表' }).click()
  await page.getByRole('button', { name: '搜索任务' }).click()
  await expect(page.getByRole('button', { name: '我的任务 不限时间' })).toBeVisible()
  await expect(page.getByPlaceholder('搜索任务和事件')).toHaveValue('')
})
