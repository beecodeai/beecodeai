import { STORAGE_KEYS } from '../../src/constants/config'
import { expect, test } from './fixtures'

test('injects the daemon host using the current storage key', async ({ page }) => {
  await page.goto('/')

  await expect
    .poll(() => page.evaluate((key) => localStorage.getItem(key), STORAGE_KEYS.DAEMON_URL))
    .toBe(process.env.PLAYWRIGHT_DAEMON_HOST)
})
