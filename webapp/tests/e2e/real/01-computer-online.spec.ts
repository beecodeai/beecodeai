import { expect, serverUrl, test } from './fixtures'

test('the phase 1 Computer is online through one explicit refresh after full readiness', async ({
  page,
}, testInfo) => {
  const computerId = process.env.ST5_COMPUTER_ID
  if (!computerId) throw new Error('ST5_COMPUTER_ID is required in phase 2')

  const initialStatusPromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/computer/status`,
  )
  const initialResourcePromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/computer/resource`,
  )
  const initialRuntimePromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/computer/runtimeInfo`,
  )
  await page.goto(`/computers/${computerId}`)
  const [initialStatus, initialResource, initialRuntime] = await Promise.all([
    initialStatusPromise,
    initialResourcePromise,
    initialRuntimePromise,
  ])
  expect(initialStatus.status()).toBe(200)
  expect(initialResource.status()).toBe(200)
  expect(initialRuntime.status()).toBe(200)
  await expect(page.getByText(computerId, { exact: true })).toBeVisible()

  const refreshedStatusPromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/computer/status`,
  )
  const refreshedResourcePromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/computer/resource`,
  )
  const refreshedRuntimePromise = page.waitForResponse(
    (response) => response.url() === `${serverUrl}/api/computer/runtimeInfo`,
  )
  await page.getByRole('button', { name: '刷新实时状态' }).click()
  const [refreshedStatus, refreshedResource, refreshedRuntime] = await Promise.all([
    refreshedStatusPromise,
    refreshedResourcePromise,
    refreshedRuntimePromise,
  ])
  expect(refreshedStatus.status()).toBe(200)
  const refreshedStatusBody = await refreshedStatus.json()
  expect(refreshedStatusBody).toEqual({ ok: true, computerId })
  expect(refreshedResource.status()).toBe(200)
  expect(refreshedRuntime.status()).toBe(200)
  await expect(page.getByText('在线')).toBeVisible()
  await expect(page.getByRole('heading', { name: '实时资源' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Runtime 信息' })).toBeVisible()

  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true })
  const deepLinkAssets: Array<{ url: string; status: number }> = []
  page.on('response', (response) => {
    if (['script', 'stylesheet'].includes(response.request().resourceType())) {
      deepLinkAssets.push({ url: response.url(), status: response.status() })
    }
  })
  await page.reload()
  await expect(page.getByText(computerId, { exact: true })).toBeVisible()
  await expect(page.getByText('在线')).toBeVisible()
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
            status: {
              url: refreshedStatus.url(),
              httpStatus: refreshedStatus.status(),
              body: refreshedStatusBody,
            },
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
