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

  await page.getByRole('button', { name: '显示密钥' }).click()
  await expect(apiKey).toHaveAttribute('type', 'text')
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

  // 清除界面设置后显示回落的环境变量值，但仍然默认掩码。
  await page.getByRole('button', { name: '清除访问密钥' }).click()
  await expect(apiKey).toHaveAttribute('type', 'password')
  await expect(apiKey).toHaveValue('env-secret-key')
  await expect(apiKey).toHaveAttribute('placeholder', '')

  await page.getByRole('button', { name: '保存' }).click()
  await expect(page.getByText('来自服务器配置')).toHaveCount(2)
  await expect(apiKey).toHaveAttribute('type', 'password')
})
