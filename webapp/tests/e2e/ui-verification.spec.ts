/**
 * UI Phase 3 — Comprehensive visual tests across all pages
 *
 * Tests: Tasks (mobile + desktop), Profile (mobile),
 * Agents, Projects, Models (desktop), plus console error checks.
 */
import { expect, test } from '@playwright/test'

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

  // Page title "任务" visible
  await expect(page.locator('h1').filter({ hasText: '任务' })).toBeVisible({ timeout: 5000 })

  // Bottom tab bar with 2 tabs (visible on mobile)
  const mobileNav = page.locator('nav').last()
  await expect(mobileNav).toBeVisible({ timeout: 5000 })

  const mobileTabs = mobileNav.locator('button')
  await expect(mobileTabs).toHaveCount(2, { timeout: 5000 })

  // Verify tab labels
  await expect(mobileTabs.nth(0)).toContainText('任务')
  await expect(mobileTabs.nth(1)).toContainText('我的')

  await page.screenshot({
    path: './tmp/phase3-tasks-mobile.png',
    fullPage: false,
  })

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

  // Page title "任务" visible
  await expect(page.locator('h1').filter({ hasText: '任务' })).toBeVisible({ timeout: 5000 })

  // "+" button exists for creating tasks
  const headerRow = page.locator('h1').locator('..')
  await expect(headerRow.locator('button')).toBeVisible({ timeout: 5000 })

  await page.screenshot({
    path: './tmp/phase3-tasks-desktop.png',
    fullPage: false,
  })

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
  const profileTab = page.getByRole('button', { name: '我的' }).last()
  await profileTab.click()
  await page.waitForTimeout(500)

  // "Agent", "项目" navigation cards visible within profile area
  await expect(page.getByText('Agent').first()).toBeVisible({ timeout: 5000 })
  await expect(page.getByText('项目').first()).toBeVisible({ timeout: 5000 })

  // Connection status card with "已连接" or "未连接" text
  const statusText = page.getByText(/已连接|未连接/).first()
  await expect(statusText).toBeVisible({ timeout: 5000 })

  await page.screenshot({
    path: './tmp/phase3-profile-mobile.png',
    fullPage: true,
  })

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

  // "+" button exists
  await expect(page.getByRole('button').filter({ hasText: '' }).first()).toBeVisible({
    timeout: 5000,
  })

  await page.screenshot({
    path: './tmp/phase3-agents.png',
    fullPage: false,
  })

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
  await page.goto('/projects', { waitUntil: 'networkidle' })
  await page.waitForTimeout(1500)

  // Header "项目" visible
  await expect(page.locator('h1').filter({ hasText: '项目' })).toBeVisible({ timeout: 5000 })

  // "+" button exists
  await expect(page.getByRole('button').filter({ hasText: '' }).first()).toBeVisible({
    timeout: 5000,
  })

  await page.screenshot({
    path: './tmp/phase3-projects.png',
    fullPage: false,
  })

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

  await page.screenshot({
    path: './tmp/phase3-models.png',
    fullPage: false,
  })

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
    { url: '/projects', label: 'projects' },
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
