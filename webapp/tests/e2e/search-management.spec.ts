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
