import { STORAGE_KEYS } from '../../src/constants/config'
import { expect, test } from './fixtures'

test('injects the Server URL using the current storage key', async ({ page }) => {
  await page.goto('/')

  await expect
    .poll(() => page.evaluate((key) => localStorage.getItem(key), STORAGE_KEYS.SERVER_URL))
    .toBe(process.env.PLAYWRIGHT_SERVER_URL)
})
