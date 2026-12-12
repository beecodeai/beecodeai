import { expect, test } from './fixtures'

test.beforeEach(async ({ page }) => {
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/reset`)
  await page.request.post(`${process.env.PLAYWRIGHT_SERVER_URL}/__test/session-visuals`)
})

test.describe('desktop large-screen layout', () => {
  test('1440 uses three columns and shows the task empty state', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto('/')
    await expect(page).toHaveURL(/\/home$/)

    await expect(page.getByTestId('desktop-nav')).toBeVisible()
    await expect(page.getByTestId('mobile-tab-bar')).toBeHidden()
    // 桌面侧栏固定宽度：第一列 64px、第二列 360px
    await expect(page.getByTestId('desktop-nav')).toHaveCSS('width', '64px')
    await expect(page.getByTestId('list-column')).toHaveCSS('width', '360px')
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

  test('selection state covers v6 §9 nested routes and the settings user row', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    const active = () => page.getByTestId('list-column').locator('[data-active="true"]')

    // 任务会话子路由保持任务高亮
    await page.goto('/home/tasks/81/sessions/201')
    await expect(page).toHaveURL(/\/home\/tasks\/81\/sessions\/201$/)
    await expect(active()).toHaveCount(1)
    await expect(active()).toContainText('Session 状态视觉验收')

    // /agents/:id 保持「智能体」高亮
    await page.goto('/agents/101')
    await expect(page).toHaveURL(/\/agents\/101$/)
    await expect(active()).toHaveCount(1)
    await expect(active()).toContainText('智能体')

    // /users/:id/memories 归「记忆」，/credentials/:id/detail 归「凭证」
    await page.goto('/users/1/memories')
    await expect(page).toHaveURL(/\/users\/1\/memories$/)
    await expect(active()).toHaveCount(1)
    await expect(active()).toContainText('记忆')

    await page.goto('/credentials/1/detail')
    await expect(page).toHaveURL(/\/credentials\/1\/detail$/)
    await expect(active()).toHaveCount(1)
    await expect(active()).toContainText('凭证')

    // /settings 高亮顶部用户行
    await page.goto('/settings')
    await expect(page).toHaveURL(/\/settings$/)
    await expect(active()).toHaveCount(1)
    await expect(active()).toContainText('Human Tester')
  })

  test('about joins the product layout on desktop and stays full screen on mobile', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto('/about')
    await expect(page).toHaveURL(/\/about$/)
    await expect(page.getByTestId('desktop-nav')).toBeVisible()
    await expect(page.getByTestId('list-column')).toBeVisible()
    // 「关于」是帮助中心的子页：右栏是独立页，左栏保持「帮助中心」高亮。
    const active = page.getByTestId('list-column').locator('[data-active="true"]')
    await expect(active).toHaveCount(1)
    await expect(active).toContainText('帮助中心')

    await page.setViewportSize({ width: 390, height: 844 })
    await expect(page.getByTestId('desktop-nav')).toBeHidden()
    await expect(page.getByTestId('list-column')).toBeHidden()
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
test.describe('任务列表滚动区', () => {
  test('滚动条只覆盖卡片区，标题栏在滚动容器之外', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 420 })
    await page.goto('/')

    const header = page.getByTestId('task-list-header')
    const scroller = page.getByTestId('task-list-scroller')
    await expect(header).toBeVisible()
    await expect(scroller).toBeVisible()

    // 标题栏不属于滚动容器：否则滑块会从页面顶端一路压过它。
    await expect(scroller.locator('[data-testid="task-list-header"]')).toHaveCount(0)
    await expect(scroller.locator('.sticky')).toHaveCount(0)

    const headerBox = await header.boundingBox()
    const scrollerBox = await scroller.boundingBox()
    expect(headerBox).not.toBeNull()
    expect(scrollerBox).not.toBeNull()
    // 滚动容器从标题栏下沿开始。
    expect(scrollerBox?.y).toBeGreaterThanOrEqual(
      (headerBox?.y ?? 0) + (headerBox?.height ?? 0) - 1,
    )

    // 列表确实可滚：内容高于容器。
    const metrics = await scroller.evaluate((el) => ({
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    }))
    expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight)
  })
})
