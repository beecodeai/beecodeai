import type { Response } from '@playwright/test'
import { expect, test, webappUrl } from './fixtures'

test('the phase 1 Computer is online through one explicit refresh after full readiness', async ({
  page,
}, testInfo) => {
  const computerId = process.env.ST5_COMPUTER_ID
  if (!computerId) throw new Error('ST5_COMPUTER_ID is required in phase 2')
  // 壳层也会给离线的「管理员电脑」发 resource/runtimeInfo；只认 phase 1 这台电脑的请求。
  const isPhase1Rpc = (response: Response, method: string) => {
    if (response.url() !== `${webappUrl}/api/${method}`) return false
    const body = response.request().postDataJSON() as { id?: number } | null
    return body?.id === Number(computerId)
  }

  const initialResourcePromise = page.waitForResponse((response) =>
    isPhase1Rpc(response, 'computer/resource'),
  )
  const initialRuntimePromise = page.waitForResponse((response) =>
    isPhase1Rpc(response, 'computer/runtimeInfo'),
  )
  await page.goto(`/resources/${computerId}`)
  const [initialResource, initialRuntime] = await Promise.all([
    initialResourcePromise,
    initialRuntimePromise,
  ])
  expect(initialResource.status()).toBe(200)
  expect(initialRuntime.status()).toBe(200)
  await expect(page).toHaveURL(new RegExp(`/resources/${computerId}$`))

  const refreshedResourcePromise = page.waitForResponse((response) =>
    isPhase1Rpc(response, 'computer/resource'),
  )
  const refreshedRuntimePromise = page.waitForResponse((response) =>
    isPhase1Rpc(response, 'computer/runtimeInfo'),
  )
  await page.getByRole('button', { name: '刷新实时资源' }).click()
  const [refreshedResource, refreshedRuntime] = await Promise.all([
    refreshedResourcePromise,
    refreshedRuntimePromise,
  ])
  expect(refreshedResource.status()).toBe(200)
  expect(refreshedRuntime.status()).toBe(200)
  await expect(page.getByText('运行正常', { exact: true })).toBeVisible()
  await expect(page.getByText('磁盘路径', { exact: true })).toBeVisible()

  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true })
  const deepLinkAssets: Array<{ url: string; status: number }> = []
  page.on('response', (response) => {
    if (['script', 'stylesheet'].includes(response.request().resourceType())) {
      deepLinkAssets.push({ url: response.url(), status: response.status() })
    }
  })
  await page.reload()
  await expect(page).toHaveURL(new RegExp(`/resources/${computerId}$`))
  await expect(page.getByText('运行正常', { exact: true })).toBeVisible()
  expect(deepLinkAssets.length).toBeGreaterThan(0)
  expect(
    deepLinkAssets.every(
      ({ url, status }) => new URL(url).pathname.startsWith('/assets/') && status === 200,
    ),
  ).toBe(true)

  await testInfo.attach('real-wire-evidence', {
    body: Buffer.from(
      JSON.stringify(
        {
          computerId,
          refresh: {
            resource: {
              url: refreshedResource.url(),
              httpStatus: refreshedResource.status(),
            },
            runtime: {
              url: refreshedRuntime.url(),
              httpStatus: refreshedRuntime.status(),
            },
          },
          deepLinkAssets,
        },
        null,
        2,
      ),
    ),
    contentType: 'application/json',
  })
})
