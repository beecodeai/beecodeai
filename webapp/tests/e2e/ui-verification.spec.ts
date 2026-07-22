/**
 * UI Phase 3 — Comprehensive visual tests across all pages
 *
 * Tests: Tasks (mobile + desktop), Profile (mobile),
 * Agents, Projects, Models (desktop), plus console error checks.
 */
import { expect, test } from './fixtures'

const DESKTOP = { width: 1280, height: 800 }
const MOBILE = { width: 390, height: 844 } // iPhone 14 Pro

// ─── 1. Tasks — Mobile (iPhone 14 Pro 390x844) ──────────────────────────

test('1. Tasks page mobile (iPhone 14 Pro)', async ({ page }) => {
  const errors: string[] = []
  const warnings: string[] = []

  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text())
    if (msg.type() === 'warning') warnings.push(msg.text())
  })

  await page.setViewportSize(MOBILE)
  await page.goto('/home', { waitUntil: 'networkidle' })
  await page.waitForTimeout(1500)

  // Acceptance seed task and real WebSocket connection are visible.
  await expect(page.locator('h1').filter({ hasText: '全部任务' })).toBeVisible({ timeout: 5000 })
  await expect(page.getByText('Acceptance UI task')).toBeVisible({ timeout: 5000 })
  await expect(page.getByText('已连接').first()).toBeVisible({ timeout: 10_000 })

  // Bottom tab bar with 2 tabs (visible on mobile)
  const mobileNav = page.locator('nav').last()
  await expect(mobileNav).toBeVisible({ timeout: 5000 })

  const mobileTabs = mobileNav.locator('button')
  await expect(mobileTabs).toHaveCount(2, { timeout: 5000 })

  // Verify tab labels
  await expect(mobileTabs.nth(0)).toContainText('任务')
  await expect(mobileTabs.nth(1)).toContainText('我的')

  expect(errors).toEqual([])
  if (warnings.length > 0) {
    console.warn(`[tasks-mobile] Console warnings:`, warnings)
  }
})

// ─── 2. Tasks — Desktop (1280x800) ──────────────────────────────────────

test('2. Tasks page desktop (1280x800)', async ({ page }) => {
  const errors: string[] = []
  const warnings: string[] = []

  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text())
    if (msg.type() === 'warning') warnings.push(msg.text())
  })

  await page.setViewportSize(DESKTOP)
  await page.goto('/home', { waitUntil: 'networkidle' })
  await page.waitForTimeout(1500)

  await expect(page.locator('h1').filter({ hasText: '全部任务' })).toBeVisible({ timeout: 5000 })
  await expect(page.getByText('Acceptance UI task')).toBeVisible({ timeout: 5000 })
  await expect(page.getByText('已连接').first()).toBeVisible({ timeout: 10_000 })

  expect(errors).toEqual([])
  if (warnings.length > 0) {
    console.warn(`[tasks-desktop] Console warnings:`, warnings)
  }
})

// ─── 3. Profile — Mobile ───────────────────────────────────────────────────

test('3. Profile page mobile', async ({ page }) => {
  const errors: string[] = []
  const warnings: string[] = []

  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text())
    if (msg.type() === 'warning') warnings.push(msg.text())
  })

  await page.setViewportSize(MOBILE)
  await page.goto('/home', { waitUntil: 'networkidle' })
  await page.waitForTimeout(1500)

  // Click on "我的" tab to switch to profile
  const profileTab = page.locator('nav').getByRole('button', { name: '我的' })
  await profileTab.click()
  await page.waitForTimeout(500)

  // Acceptance resource counts are rendered from the connected daemon.
  await expect(page.getByText('Agent').first()).toBeVisible({ timeout: 5000 })
  await expect(page.getByRole('button', { name: '代码库' })).toBeVisible({ timeout: 5000 })

  // This must be a live WebSocket connection, not merely a rendered profile card.
  await expect(page.getByText(/我的\s*已连接/)).toBeVisible({ timeout: 10_000 })

  expect(errors).toEqual([])
  if (warnings.length > 0) {
    console.warn(`[profile-mobile] Console warnings:`, warnings)
  }
})

// ─── 4. Agents list — Desktop ──────────────────────────────────────────────

test('4. Agents list desktop', async ({ page }) => {
  const errors: string[] = []
  const warnings: string[] = []

  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text())
    if (msg.type() === 'warning') warnings.push(msg.text())
  })

  await page.setViewportSize(DESKTOP)
  await page.goto('/agents', { waitUntil: 'networkidle' })
  await page.waitForTimeout(1500)

  // Header "Agent" visible
  await expect(page.locator('h1').filter({ hasText: 'Agent' })).toBeVisible({ timeout: 5000 })
  await expect(page.getByText('rt-claude')).toBeVisible({ timeout: 5000 })
  await expect(page.getByText('rt-pi')).toBeVisible({ timeout: 5000 })

  expect(errors).toEqual([])
  if (warnings.length > 0) {
    console.warn(`[agents] Console warnings:`, warnings)
  }
})

// ─── 5. Projects list — Desktop ────────────────────────────────────────────

test('5. Projects list desktop', async ({ page }) => {
  const errors: string[] = []
  const warnings: string[] = []

  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text())
    if (msg.type() === 'warning') warnings.push(msg.text())
  })

  await page.setViewportSize(DESKTOP)
  await page.goto('/repos', { waitUntil: 'networkidle' })
  await page.waitForTimeout(1500)

  await expect(page.locator('h1').filter({ hasText: '代码库' })).toBeVisible({ timeout: 5000 })
  await expect(page.getByText('acc-ui-repo')).toBeVisible({ timeout: 5000 })

  expect(errors).toEqual([])
  if (warnings.length > 0) {
    console.warn(`[projects] Console warnings:`, warnings)
  }
})

// ─── 6. Models page — Desktop ──────────────────────────────────────────────

test('6. Models page desktop', async ({ page }) => {
  const errors: string[] = []
  const warnings: string[] = []

  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text())
    if (msg.type() === 'warning') warnings.push(msg.text())
  })

  await page.setViewportSize(DESKTOP)
  await page.goto('/models', { waitUntil: 'networkidle' })
  await page.waitForTimeout(1500)

  // Header "模型" visible
  await expect(page.locator('text=模型').first()).toBeVisible({
    timeout: 5000,
  })
  await expect(page.getByText('acc-anthropic')).toBeVisible({ timeout: 5000 })

  expect(errors).toEqual([])
  if (warnings.length > 0) {
    console.warn(`[models] Console warnings:`, warnings)
  }
})

// ─── 7. Console error summary across all pages ─────────────────────────────

test('7. Console error summary across all pages', async ({ page }) => {
  const pages = [
    { url: '/home', label: 'tasks' },
    { url: '/agents', label: 'agents' },
    { url: '/repos', label: 'repos' },
    { url: '/models', label: 'models' },
  ]

  const allErrors: string[] = []
  const allWarnings: string[] = []

  for (const { url, label } of pages) {
    const navErrors: string[] = []
    const navWarnings: string[] = []

    const handler = (msg: any) => {
      if (msg.type() === 'error') navErrors.push(`[${label}] ${msg.text()}`)
      if (msg.type() === 'warning') navWarnings.push(`[${label}] ${msg.text()}`)
    }

    page.on('console', handler)

    await page.setViewportSize(DESKTOP)
    await page.goto(url, { waitUntil: 'networkidle' })
    await page.waitForTimeout(1500)

    // Remove handler to avoid duplicate accumulation
    page.off('console', handler)

    allErrors.push(...navErrors)
    allWarnings.push(...navWarnings)
  }

  if (allErrors.length > 0) {
    console.error('CONSOLE ERRORS FOUND:')
    allErrors.forEach((e) => {
      console.error('  ', e)
    })
  }

  if (allWarnings.length > 0) {
    console.warn('CONSOLE WARNINGS FOUND:')
    allWarnings.forEach((w) => {
      console.warn('  ', w)
    })
  }

  // Hard fail on any console errors
  expect(allErrors).toEqual([])
})
