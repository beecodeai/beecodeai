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
  await expect(page.getByText('50%')).toBeVisible()
  await expect(page.getByRole('button', { name: '正在重建' })).toBeDisabled()

  await setState(request, 'unavailable')
  await page.reload()
  await expect(page.getByRole('heading', { name: '不可用' })).toBeVisible()
  await expect(page.getByText('Task 和 Event 仍可正常使用。')).toBeVisible()
})

test('confirms a rebuild and retries a failed rebuild', async ({ page, request }) => {
  await setState(request, 'normal')
  await page.goto('/search-service')
  page.once('dialog', (dialog) => dialog.accept())
  await page.getByRole('button', { name: '重建索引' }).click()
  await expect(page.getByRole('heading', { name: '重建中' })).toBeVisible()

  await setState(request, 'normal', true)
  await page.reload()
  await expect(page.getByText('batch_rejected')).toBeVisible()
  page.once('dialog', (dialog) => dialog.accept())
  await page.getByRole('button', { name: '重试重建' }).click()
  await expect(page.getByRole('heading', { name: '重建中' })).toBeVisible()
})

test('echoes remote config, masks the api key, saves and clears an override', async ({
  page,
  request,
}) => {
  await request.post(`${serverUrl}/__test/reset`)
  await request.post(`${serverUrl}/__test/server-config`, {
    data: {
      url: 'http://meilisearch:7700',
      apiKey: 'super-secret-key',
      indexName: 'tasks_staging',
    },
  })
  await page.goto('/search-service')

  await expect(page.getByRole('heading', { name: '远程配置' })).toBeVisible()
  await expect(page.getByLabel('Meilisearch 地址')).toHaveValue('http://meilisearch:7700')
  await expect(page.getByLabel('搜索索引名')).toHaveValue('tasks_staging')
  // 密钥默认以密码框回显真实值（不是掩码字符串）。
  const apiKey = page.getByLabel('Meilisearch 密钥')
  await expect(apiKey).toHaveAttribute('type', 'password')
  await expect(apiKey).toHaveValue('super-secret-key')
  await expect(page.getByText('数据库', { exact: true })).toHaveCount(3)

  // 默认掩码态：密钥以密码框呈现。
  await page.screenshot({ path: '/tmp/43418-search-config-masked.png', fullPage: true })

  // 「显示」切换后明文可见。
  await page.getByRole('button', { name: '显示' }).click()
  await expect(apiKey).toHaveAttribute('type', 'text')

  await page.screenshot({ path: '/tmp/43418-search-config.png', fullPage: true })

  // 改索引名保存后界面回显新值。
  await page.getByLabel('搜索索引名').fill('tasks_demo')
  await page.getByRole('button', { name: '保存配置' }).click()
  await expect(page.getByLabel('搜索索引名')).toHaveValue('tasks_demo')

  // 显式清除数据库覆盖后回落到默认值。
  await page.getByRole('button', { name: '清除数据库覆盖' }).nth(2).click()
  await page.getByRole('button', { name: '确认清除' }).click()
  await expect(page.getByLabel('搜索索引名')).toHaveValue('tasks')
  await expect(page.getByText('默认值', { exact: true })).toBeVisible()
})
