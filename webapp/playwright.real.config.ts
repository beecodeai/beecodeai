import { defineConfig, devices } from '@playwright/test'

const baseURL = process.env.PLAYWRIGHT_BASE_URL
if (!baseURL) throw new Error('PLAYWRIGHT_BASE_URL is required')
const phase = process.env.ST5_PHASE ?? 'all'
if (!['setup', 'business', 'all'].includes(phase)) throw new Error(`Unknown ST5_PHASE: ${phase}`)

export default defineConfig({
  testDir: './tests/e2e/real',
  testMatch: '**/*.spec.ts',
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  workers: 1,
  reporter: [
    ['list'],
    ['html', { outputFolder: `playwright-report/real-environment/${phase}`, open: 'never' }],
    ['json', { outputFile: `test-results/real-environment/${phase}.json` }],
  ],
  outputDir: `test-results/real-environment/artifacts/${phase}`,
  use: {
    baseURL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
})
