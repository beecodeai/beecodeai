import { expect, test } from './fixtures'

test.beforeEach(async ({ page }) => {
  await page.request.post(process.env.PLAYWRIGHT_SERVER_URL + '/__test/reset')
  await page.request.post(process.env.PLAYWRIGHT_SERVER_URL + '/__test/session-visuals')
})

test.describe('desktop large-screen layout', () => {
  test('1440 uses three columns and shows the task empty state', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto('/')
    await expect(page).toHaveURL(/\/home$/)

    await expect(page.getByTestId('desktop-nav')).toBeVisible()
    await expect(page.getByTestId('mobile-tab-bar')).toBeHidden()
    await expect(page.getByRole('button', { name: '打开任务 Session 状态视觉验收' })).toBeVisible()
    await expect(page.getByText('选择一个任务查看详情')).toBeVisible()
  })

  test('1280 still uses three columns', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 })
    await page.goto('/')
    await expect(page.getByTestId('desktop-nav')).toBeVisible()
    await expect(page.getByText('选择一个任务查看详情')).toBeVisible()
  })

  test('keeps the task highlighted across detail and edit subroutes', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto('/')
    await page.getByRole('button', { name: '打开任务 Session 状态视觉验收' }).click()
    await expect(page).toHaveURL(/\/home\/tasks\/81$/)
    await expect(page.locator('[data-active="true"]')).toContainText('Session 状态视觉验收')
    await expect(page.getByText('选择一个任务查看详情')).toBeHidden()
    // 详情/事件加载失败不得把中列列表整块替换成错误页
    await page.waitForTimeout(1200)
    await expect(page.getByTestId('list-column').getByText('无法连接到 Server 服务')).toHaveCount(0)

    await page.goto('/home/tasks/81/edit')
    await expect(page).toHaveURL(/\/home\/tasks\/81\/edit$/)
    await expect(page.locator('[data-active="true"]')).toContainText('Session 状态视觉验收')
  })

  test('profile list drives the right column and highlights the active entry', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto('/')
    await page.getByTestId('desktop-nav').getByRole('button', { name: '我的' }).click()
    await expect(page).toHaveURL(/\/home\?tab=profile$/)
    await expect(page.getByText('从左侧选择一项设置')).toBeVisible()

    await page.getByTestId('list-column').getByRole('button', { name: '智能体' }).click()
    await expect(page).toHaveURL(/\/agents$/)
    await expect(page.locator('[data-active="true"]')).toContainText('智能体')
  })
})

test.describe('mobile layout stays single column', () => {
  test('390 keeps the bottom tab bar and opens the task full screen', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/')
    await expect(page.getByTestId('mobile-tab-bar')).toBeVisible()
    await expect(page.getByTestId('desktop-nav')).toBeHidden()
    await expect(page.getByText('选择一个任务查看详情')).toBeHidden()

    await page.getByRole('button', { name: '打开任务 Session 状态视觉验收' }).click()
    await expect(page).toHaveURL(/\/home\/tasks\/81$/)
    await expect(page.getByTestId('mobile-tab-bar')).toBeHidden()
  })
})
