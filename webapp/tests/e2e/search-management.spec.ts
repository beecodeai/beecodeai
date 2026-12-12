import { expect, test } from './fixtures'

const serverUrl = process.env.PLAYWRIGHT_SERVER_URL!

async function setState(
  request: Parameters<Parameters<typeof test>[1]>[0]['request'],
  state: 'normal' | 'degraded' | 'rebuilding' | 'unavailable',
  rebuildFailed = false,
) {
  await request.post(`${serverUrl}/__test/reset`)
  await request.post(`${serverUrl}/__test/search-management`, {
    data: { state, rebuildFailed },
  })
}

test('shows normal, delayed, rebuilding and unavailable search states', async ({
  page,
  request,
}) => {
  await setState(request, 'normal')
  await page.goto('/search-service')
  await expect(page.getByRole('heading', { name: '正常' })).toBeVisible()
  await expect(page.getByText('64,382 篇')).toBeVisible()

  await setState(request, 'degraded')
  await page.reload()
  await expect(page.getByRole('heading', { name: '同步延迟' })).toBeVisible()
  await expect(page.getByText('document_too_large')).toBeVisible()

  await setState(request, 'rebuilding')
  await page.reload()
  await expect(page.getByRole('heading', { name: '重建中' })).toBeVisible()
  await expect(page.getByText('75%')).toBeVisible()
  await expect(page.getByText('已索引 48,000 / 64,382 篇文档 · 当前步骤 写入文档')).toBeVisible()
  await expect(page.getByRole('button', { name: '正在重建' })).toBeDisabled()

  await setState(request, 'unavailable')
  await page.reload()
  await expect(page.getByRole('heading', { name: '不可用' })).toBeVisible()
  await expect(page.getByText('任务和事件仍可正常使用。')).toBeVisible()
})

test('distinguishes a missing index and configuration problems from an outage', async ({
  page,
  request,
}) => {
  await request.post(`${serverUrl}/__test/search-management`, {
    data: { state: 'unavailable', available: true, activeIndex: false },
  })
  await page.goto('/search-service')
  await expect(page.getByRole('heading', { name: '索引尚未建立' })).toBeVisible()
  await expect(page.getByText('尚未建立', { exact: true })).toBeVisible()
  await expect(page.getByText('0 篇')).toBeVisible()
  await expect(page.getByRole('heading', { name: '不可用' })).not.toBeVisible()

  await request.post(`${serverUrl}/__test/search-management`, {
    data: { state: 'unavailable', available: false, activeIndex: false, configError: 'missing' },
  })
  await page.reload()
  await expect(page.getByRole('heading', { name: '未配置' })).toBeVisible()

  await request.post(`${serverUrl}/__test/search-management`, {
    data: { state: 'unavailable', available: false, activeIndex: false, configError: 'invalid' },
  })
  await page.reload()
  await expect(page.getByRole('heading', { name: '配置有误' })).toBeVisible()

  await request.post(`${serverUrl}/__test/search-management`, {
    data: { state: 'unavailable' },
  })
  await page.reload()
  await expect(page.getByRole('heading', { name: '不可用' })).toBeVisible()
  await expect(page.getByText('无法连接搜索服务')).toBeVisible()
})

test('shows live bulk progress and the completed rebuild state', async ({ page, request }) => {
  await request.post(`${serverUrl}/__test/reset`)
  await request.post(`${serverUrl}/__test/search-management`, { data: { state: 'rebuilding' } })
  await page.goto('/search-service')
  const card = page.locator('section').filter({ hasText: '索引重建' })
  await expect(card.getByText('75%')).toBeVisible()
  await expect(card.getByText('已索引 48,000 / 64,382 篇文档 · 当前步骤 写入文档')).toBeVisible()
  await card.scrollIntoViewIfNeeded()
  await card.screenshot({ path: '/tmp/43514-bulk-progress.png' })

  await request.post(`${serverUrl}/__test/search-management`, {
    data: { state: 'rebuilding', rebuildNoProgress: true },
  })
  await page.reload()
  await expect(card.getByText('正在索引…')).toBeVisible()
  await card.scrollIntoViewIfNeeded()
  await card.screenshot({ path: '/tmp/43514-bulk-degraded.png' })

  await request.post(`${serverUrl}/__test/search-management`, {
    data: { state: 'normal', rebuildSucceeded: true },
  })
  await page.reload()
  await expect(card.getByText('上次重建成功')).toBeVisible()
  await card.scrollIntoViewIfNeeded()
  await card.screenshot({ path: '/tmp/43514-rebuild-completed.png' })
})

test('confirms a rebuild and retries a failed rebuild', async ({ page, request }) => {
  await setState(request, 'normal')
  await page.goto('/search-service')
  await page.getByRole('button', { name: '重建索引' }).click()
  const confirm = page.getByRole('dialog', { name: '重建搜索索引？' })
  await expect(confirm).toBeVisible()
  await confirm.getByRole('button', { name: '重建', exact: true }).click()
  await expect(page.getByRole('heading', { name: '重建中' })).toBeVisible()

  await setState(request, 'normal', true)
  await page.reload()
  await expect(page.getByText('batch_rejected')).toBeVisible()
  await page.getByRole('button', { name: '重试重建' }).click()
  await expect(confirm).toBeVisible()
  await confirm.getByRole('button', { name: '重建', exact: true }).click()
  await expect(page.getByRole('heading', { name: '重建中' })).toBeVisible()
})

test('mobile: echoes the search config, masks the key and clears an override', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await request.post(`${serverUrl}/__test/reset`)
  await request.post(`${serverUrl}/__test/server-config`, {
    data: {
      url: 'http://meilisearch:7700',
      apiKey: 'super-secret-key',
      indexName: 'tasks_staging',
    },
  })
  await page.goto('/search-service')

  await expect(page.getByRole('heading', { name: '搜索配置' })).toBeVisible()
  await expect(page.getByLabel('服务地址', { exact: true })).toHaveValue('http://meilisearch:7700')
  await expect(page.getByLabel('索引名称', { exact: true })).toHaveValue('tasks_staging')
  // 密钥默认以密码框回显真实值（不是掩码字符串）。
  const apiKey = page.getByLabel('访问密钥', { exact: true })
  await expect(apiKey).toHaveAttribute('type', 'password')
  await expect(apiKey).toHaveValue('super-secret-key')
  await expect(page.getByText('来自界面设置')).toHaveCount(3)

  // 手机端默认掩码态：密钥只显示圆点，右侧是小眼睛。
  await page.screenshot({ path: '/tmp/43418-mobile-config-masked.png', fullPage: true })

  // 点小眼睛后明文可见，图标切换为"隐藏"。
  await page.getByRole('button', { name: '显示密钥' }).click()
  await expect(apiKey).toHaveAttribute('type', 'text')
  await expect(page.getByRole('button', { name: '隐藏密钥' })).toBeVisible()

  await page.screenshot({ path: '/tmp/43418-mobile-config-revealed.png', fullPage: true })

  // 点清除后输入框清空，占位符显示清除后会沿用的值。
  await page.getByRole('button', { name: '清除索引名称' }).click()
  await expect(page.getByLabel('索引名称', { exact: true })).toHaveValue('')
  await expect(page.getByLabel('索引名称', { exact: true })).toHaveAttribute('placeholder', 'tasks')
  await page.getByRole('button', { name: '保存' }).click()
  await expect(page.getByText('来自默认值')).toBeVisible()
  await page.screenshot({ path: '/tmp/43418-mobile-config-cleared.png', fullPage: true })

  // 再写一个值，保存后回显。
  await page.getByLabel('索引名称', { exact: true }).fill('tasks_demo')
  await page.getByRole('button', { name: '保存' }).click()
  await expect(page.getByLabel('索引名称', { exact: true })).toHaveValue('tasks_demo')
  await expect(page.getByText('来自界面设置')).toHaveCount(3)
})

test('mobile: keeps an environment-sourced api key masked until revealed', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await request.post(`${serverUrl}/__test/reset`)
  await request.post(`${serverUrl}/__test/server-config-env`, {
    data: { url: 'http://meilisearch:7700', apiKey: 'env-secret-key' },
  })
  await page.goto('/search-service')

  // 环境变量来源的密钥默认掩码，真实值只在 input value 里、不落到页面文本或 placeholder。
  const apiKey = page.getByLabel('访问密钥', { exact: true })
  await expect(apiKey).toHaveAttribute('type', 'password')
  await expect(apiKey).toHaveValue('env-secret-key')
  await expect(apiKey).toHaveAttribute('placeholder', '')
  await expect(page.getByText('来自服务器配置')).toHaveCount(2)
  await expect(page.getByText('env-secret-key')).toHaveCount(0)
  // env/default 未修改态不显示"点了没作用"的清除按钮。
  await expect(page.getByRole('button', { name: '清除访问密钥' })).toHaveCount(0)

  await page.getByRole('button', { name: '显示密钥' }).click()
  await expect(apiKey).toHaveAttribute('type', 'text')

  // 手工删空回到服务器上的值（不会提交非法空值）。
  await apiKey.fill('')
  await expect(apiKey).toHaveValue('env-secret-key')
})

test('mobile: clearing a database api key falls back to the masked environment value', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await request.post(`${serverUrl}/__test/reset`)
  await request.post(`${serverUrl}/__test/server-config`, { data: { apiKey: 'db-secret-key' } })
  await request.post(`${serverUrl}/__test/server-config-env`, {
    data: { url: 'http://meilisearch:7700', apiKey: 'env-secret-key' },
  })
  await page.goto('/search-service')

  const apiKey = page.getByLabel('访问密钥', { exact: true })
  await expect(apiKey).toHaveAttribute('type', 'password')
  await expect(apiKey).toHaveValue('db-secret-key')

  // 先看到明文，再清除界面设置：必须恢复默认掩码并显示回落值。
  await page.getByRole('button', { name: '显示密钥' }).click()
  await expect(apiKey).toHaveAttribute('type', 'text')
  await page.getByRole('button', { name: '清除访问密钥' }).click()
  await expect(apiKey).toHaveAttribute('type', 'password')
  await expect(apiKey).toHaveValue('env-secret-key')
  await expect(apiKey).toHaveAttribute('placeholder', '')

  await page.getByRole('button', { name: '保存' }).click()
  await expect(page.getByText('来自服务器配置')).toHaveCount(2)
  await expect(apiKey).toHaveAttribute('type', 'password')
})

test('mobile: emptying a database api key saves as "use server config"', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await request.post(`${serverUrl}/__test/reset`)
  await request.post(`${serverUrl}/__test/server-config`, { data: { apiKey: 'db-secret-key' } })
  await request.post(`${serverUrl}/__test/server-config-env`, {
    data: { url: 'http://meilisearch:7700', apiKey: 'env-secret-key' },
  })
  await page.goto('/search-service')

  const apiKey = page.getByLabel('访问密钥', { exact: true })
  await expect(apiKey).toHaveValue('db-secret-key')

  // 手工删空 = 沿用服务器配置：可保存，且服务端不返回 empty-value。
  await apiKey.fill('')
  await page.getByRole('button', { name: '保存' }).click()
  await expect(page.getByText('来自服务器配置')).toHaveCount(2)
  await expect(apiKey).toHaveAttribute('type', 'password')
  await expect(apiKey).toHaveValue('env-secret-key')
})
