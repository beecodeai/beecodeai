import { expect, test } from './fixtures'

test.beforeEach(async ({ page }) => {
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/reset`)
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/session-visuals`)
})

test('open loads once, switching collections is request-free, closed loads on expand', async ({
  page,
}) => {
  const listRequests: string[] = []
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.pathname === '/api/task/list') listRequests.push(request.postData() ?? '')
  })

  await page.setViewportSize({ width: 360, height: 900 })
  await page.goto('/')
  await expect(page.getByText('Session 状态视觉验收')).toBeVisible()

  // 首屏只批量拉 open，不预拉 closed。
  expect(listRequests.some((body) => body.includes('"status":"open"'))).toBe(true)
  expect(listRequests.some((body) => body.includes('"status":"closed"'))).toBe(false)

  // 切换清单零网络请求。
  const beforeSwitch = listRequests.length
  await page.getByRole('heading', { name: '我的任务' }).click()
  await page.getByRole('button', { name: /全部任务/ }).click()
  await page.waitForTimeout(400)
  expect(listRequests.length).toBe(beforeSwitch)

  // 展开「已关闭」才按需请求 closed。
  await page.getByText('已关闭', { exact: true }).click()
  await expect
    .poll(() => listRequests.some((body) => body.includes('"status":"closed"')))
    .toBe(true)
})
