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
  await expect(page.getByRole('button', { name: '全部任务 不限时间' })).toBeVisible()
  // 空态要把「任务 ID」列为可搜索对象，用户才知道能按 ID 找任务。
  await expect(page.getByText('输入关键词，搜索任务标题、描述、事件正文和任务 ID')).toBeVisible()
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
    teamIds: [1],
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
  // 命中事件正文：进任务对话页并带上事件锚点。
  await expect(page).toHaveURL(/\/home\/tasks\/7108\?focus=event:8007$/)
  const list = page.getByTestId('task-event-list')
  const target = list.locator('[data-index]').filter({ hasText: '包含中文的事件正文' })
  await expect(target.getByText('包含中文的事件正文', { exact: true })).toBeInViewport()
  const highlight = target.locator('[class*="shadow-"][class*="191,36,0.6"]')
  await expect(highlight).toBeVisible()
  const top = () =>
    target.evaluate((row) => {
      const scroller = row.closest('[data-testid="task-event-list"]')!
      return row.getBoundingClientRect().top - scroller.getBoundingClientRect().top
    })
  await expect.poll(async () => Math.abs((await top()) - 8)).toBeLessThanOrEqual(1)
  await expect(highlight).toHaveCount(0)
  expect(Math.abs((await top()) - 8)).toBeLessThanOrEqual(1)
  await page.getByRole('button', { name: '返回任务列表' }).click()
  await expect(page).toHaveURL(/\/home\/search$/)
  await expect.poll(() => results.evaluate((element) => element.scrollTop)).toBeGreaterThan(300)

  await page.getByRole('button', { name: '全部任务 不限时间' }).click()
  await expect(page.getByRole('heading', { name: '筛选搜索' })).toBeVisible()
  await expect(page.locator('button button')).toHaveCount(0)
  await expect(page.getByPlaceholder('搜索代码库')).toHaveCount(0)
  const teamScope = page.getByRole('button', { name: /验收团队/ })
  await expect(teamScope).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: '近 7 天' }).click()
  await page.getByRole('button', { name: '应用筛选' }).click()
  await expect(
    results.getByRole('button', { name: '打开任务 搜索结果任务 1', exact: true }),
  ).toBeVisible()
  await expect(page.getByRole('button', { name: /全部任务.*近 7 天/ })).toBeVisible()
  requests = await request.get(`${serverUrl}/__test/requests`).then((response) => response.json())
  const filteredRequest = requests
    .filter((entry: { path: string }) => entry.path === '/api/task/search')
    .at(-1)?.body
  expect(filteredRequest.teamIds).toEqual([1])
  expect(filteredRequest.createdAtFrom).toEqual(expect.any(Number))
  expect(filteredRequest.createdAtTo).toEqual(expect.any(Number))
  expect(filteredRequest.createdAtTo - filteredRequest.createdAtFrom).toBe(
    7 * 24 * 60 * 60 * 1000 - 1,
  )

  await results.getByRole('button', { name: '打开任务 搜索结果任务 1', exact: true }).click()
  await expect(page).toHaveURL(/\/home\/tasks\/7101\?focus=event:8000$/)
  await page.getByRole('button', { name: '返回任务列表' }).click()
  await expect(page).toHaveURL(/\/home\/search$/)
  await expect(page.getByPlaceholder('搜索任务和事件')).toHaveValue('中文')
  await expect(
    results.getByRole('button', { name: '打开任务 搜索结果任务 1', exact: true }),
  ).toBeVisible()

  await page.getByRole('button', { name: '返回任务列表' }).click()
  await page.getByRole('button', { name: '搜索任务' }).click()
  await expect(page.getByRole('button', { name: '全部任务 不限时间' })).toBeVisible()
  await expect(page.getByPlaceholder('搜索任务和事件')).toHaveValue('')

  // 手机宽度下「任务 ID」不能被拆开成两行（390 曾出现「任务 」+「ID」独占一行）。
  await page.setViewportSize({ width: 390, height: 844 })
  const splitInsideTaskId = await page
    .getByText('输入关键词，搜索任务标题、描述、事件正文和任务 ID')
    .evaluate((node) => {
      const text = node.textContent ?? ''
      const start = text.indexOf('任务 ID')
      if (start < 0) return true
      const lineTopAt = (offset: number): number | null => {
        const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT)
        let remaining = offset
        for (let current = walker.nextNode(); current; current = walker.nextNode()) {
          const length = current.textContent?.length ?? 0
          if (remaining >= length) {
            remaining -= length
            continue
          }
          const range = document.createRange()
          range.setStart(current, remaining)
          range.setEnd(current, Math.min(length, remaining + 1))
          return Math.round(range.getBoundingClientRect().top)
        }
        return null
      }
      const first = lineTopAt(start)
      const last = lineTopAt(start + '任务 ID'.length - 1)
      return first === null || last === null || first !== last
    })
  expect(splitInsideTaskId).toBe(false)
})
