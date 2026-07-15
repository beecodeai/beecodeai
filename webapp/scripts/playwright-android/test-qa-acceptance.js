import { mkdir } from 'node:fs/promises'
import { _android as android } from 'playwright'
import { loadConfig } from './config.js'

const config = loadConfig()
const SCREENSHOT_DIR = './tmp/qa-acceptance'

async function runQATest() {
  await mkdir(SCREENSHOT_DIR, { recursive: true })
  console.log('=== QA Acceptance Test ===')
  console.log(`Device: ${config.deviceSerial}`)
  console.log(`Package: ${config.appPkgDev}`)
  console.log(`Daemon: ${config.lanIp}:${config.daemonPort}`)
  console.log()

  const results = { passed: [], failed: [], warnings: [] }
  const consoleErrors = []
  const mixedContentErrors = []

  try {
    // Step 1: Connect to device
    console.log('[1/8] Connecting to Android device...')
    const devices = await android.devices()
    const device = devices.find((d) => d.serial() === config.deviceSerial)
    if (!device) {
      console.error(
        `Device ${config.deviceSerial} not found. Available: ${devices.map((d) => d.serial()).join(', ')}`,
      )
      return
    }
    console.log(`  Connected to ${device.serial()}`)
    results.passed.push('Device connection')

    // Step 2: Get WebView
    console.log('[2/8] Getting WebView...')
    const webviews = await device.webViews()
    console.log(`  Found ${webviews.length} webviews`)
    let targetPage = null
    for (const wv of webviews) {
      console.log(`  WebView: ${wv.pkg()}`)
      if (wv.pkg() === config.appPkgDev) {
        targetPage = await wv.page()
        break
      }
    }
    if (!targetPage) {
      results.failed.push('WebView not found')
      console.error('  FAIL: Could not find APP WebView')
      return
    }
    console.log(`  Found WebView: ${targetPage.url()}`)
    results.passed.push('WebView connection')

    // Set up console monitoring
    targetPage.on('console', (msg) => {
      const text = msg.text()
      if (msg.type() === 'error') {
        consoleErrors.push(text)
      }
      if (text.includes('Mixed Content') || text.includes('mixed content')) {
        mixedContentErrors.push(text)
      }
    })
    targetPage.on('pageerror', (error) => {
      consoleErrors.push(`PAGE_ERROR: ${error.message}`)
    })

    // Step 3: Screenshot initial state (setup page)
    console.log('[3/8] Capturing setup page...')
    await targetPage.waitForTimeout(2000)
    await targetPage.screenshot({ path: `${SCREENSHOT_DIR}/01-setup-page.png` })
    console.log('  Screenshot: 01-setup-page.png')

    // Step 4: Configure daemon connection
    console.log('[4/8] Configuring daemon connection...')
    // Find the hostname input (first text input) and fill with LAN IP
    const inputs = await targetPage.$$('input')
    if (inputs.length >= 2) {
      await inputs[0].click()
      await inputs[0].fill(config.lanIp)
      console.log(`  Hostname changed to ${config.lanIp}`)

      await inputs[1].click()
      await inputs[1].fill(config.daemonPort)
      console.log(`  Port changed to ${config.daemonPort}`)
    }

    await targetPage.screenshot({ path: `${SCREENSHOT_DIR}/02-daemon-config.png` })
    console.log('  Screenshot: 02-daemon-config.png')

    // Step 5: Click connect
    console.log('[5/8] Connecting to daemon...')
    const connectButton = await targetPage.$('button:has-text("连接")')
    if (connectButton) {
      await connectButton.click()
      console.log('  Connect button clicked')
    } else {
      const buttons = await targetPage.$$('button')
      for (const btn of buttons) {
        const text = await btn.textContent()
        if (text?.includes('连接') || text?.includes('Connect')) {
          await btn.click()
          console.log('  Connect button clicked')
          break
        }
      }
    }

    // Wait for connection
    console.log('  Waiting for connection...')
    await targetPage.waitForTimeout(5000)
    await targetPage.screenshot({ path: `${SCREENSHOT_DIR}/03-after-connect.png` })
    console.log('  Screenshot: 03-after-connect.png')

    // Check if connected
    const currentUrl = targetPage.url()
    console.log(`  Current URL: ${currentUrl}`)
    if (
      currentUrl.includes('/home') ||
      currentUrl.includes('/messages') ||
      !currentUrl.includes('setup')
    ) {
      results.passed.push('Daemon connection')
      console.log('  PASS: Connected to daemon')
    } else {
      results.warnings.push('May not have connected to daemon (still on setup page)')
      console.log('  WARN: Still on setup page')
    }

    // Step 6: Navigate to issues/tasks page
    console.log('[6/8] Navigating to tasks/issues page...')
    const tasksNav = await targetPage.$(
      'a[href*="issue"], a[href*="task"], button:has-text("任务"), a:has-text("任务")',
    )
    if (tasksNav) {
      await tasksNav.click()
      console.log('  Clicked tasks navigation')
    } else {
      const navItems = await targetPage.$$('nav a, [role="tablist"] button, .tab-bar a')
      for (const item of navItems) {
        const text = await item.textContent()
        if (text?.includes('任务') || text?.includes('Task') || text?.includes('Issue')) {
          await item.click()
          console.log(`  Clicked nav: ${text.trim()}`)
          break
        }
      }
    }

    await targetPage.waitForTimeout(3000)
    await targetPage.screenshot({ path: `${SCREENSHOT_DIR}/04-issues-page.png` })
    console.log('  Screenshot: 04-issues-page.png')

    // Step 7: Verify issue list renders
    console.log('[7/8] Verifying issue list rendering...')
    await targetPage.content()
    const pageText = await targetPage.evaluate(() => document.body.innerText)

    const hasNoTasksMessage = pageText.includes('暂无任务') || pageText.includes('No tasks')
    const hasIssueItems = await targetPage.$$(
      'li, [class*="issue"], [class*="task"], [data-testid*="issue"]',
    )

    if (hasNoTasksMessage) {
      results.warnings.push('Issue list shows "暂无任务" - may be empty or not rendering')
      console.log('  WARN: "暂无任务" message detected')
    }

    if (hasIssueItems.length > 0) {
      results.passed.push('Issue list rendering')
      console.log(`  PASS: Found ${hasIssueItems.length} list items`)
    } else if (!hasNoTasksMessage) {
      results.passed.push('Issue list rendering (no "暂无任务" shown)')
      console.log('  PASS: No "暂无任务" message, list appears to have content')
    } else {
      results.failed.push('Issue list not rendering')
      console.log('  FAIL: Issue list may not be rendering')
    }

    // Step 8: Check for Mixed Content errors
    console.log('[8/8] Checking for Mixed Content errors...')
    await targetPage.waitForTimeout(2000)

    const diagnostics = await targetPage.evaluate(() => {
      return {
        errors: window.__APP_DIAGNOSTICS__?.errors || [],
        eventLog: window.__APP_DIAGNOSTICS__?.getEventLog()?.length || 0,
      }
    })
    console.log(`  Diagnostic errors: ${diagnostics.errors.length}`)
    console.log(`  Event log entries: ${diagnostics.eventLog}`)

    if (mixedContentErrors.length > 0) {
      results.failed.push(`Mixed Content errors found: ${mixedContentErrors.length}`)
      console.log('  FAIL: Mixed Content errors detected:')
      for (const e of mixedContentErrors) console.log(`    - ${e}`)
    } else {
      results.passed.push('No Mixed Content errors')
      console.log('  PASS: No Mixed Content errors')
    }

    const reactErrors = consoleErrors.filter(
      (e) => e.includes('Cannot convert') || e.includes('undefined or null') || e.includes('React'),
    )
    if (reactErrors.length > 0) {
      results.failed.push(`React errors: ${reactErrors.length}`)
      console.log('  FAIL: React errors detected:')
      for (const e of reactErrors) console.log(`    - ${e}`)
    } else {
      results.passed.push('No React errors')
      console.log('  PASS: No React errors')
    }

    const diagErrors = diagnostics.errors.filter(
      (e) => e.message?.includes('Cannot convert') || e.message?.includes('Mixed Content'),
    )
    if (diagErrors.length > 0) {
      results.failed.push(`Diagnostic errors: ${diagErrors.length}`)
      for (const e of diagErrors) console.log(`    - ${e.message}`)
    }

    await targetPage.screenshot({ path: `${SCREENSHOT_DIR}/05-final-state.png` })
    console.log('  Screenshot: 05-final-state.png')

    // Additional QA checks
    console.log('\n=== Additional QA Checks ===')

    const messagesNav = await targetPage.$(
      'a[href*="message"], button:has-text("消息"), a:has-text("消息")',
    )
    if (messagesNav) {
      await messagesNav.click()
      await targetPage.waitForTimeout(2000)
      await targetPage.screenshot({ path: `${SCREENSHOT_DIR}/06-messages-page.png` })
      console.log('  Screenshot: 06-messages-page.png')
      results.passed.push('Messages page accessible')
    }

    const profileNav = await targetPage.$(
      'a[href*="profile"], a[href*="mine"], button:has-text("我的"), a:has-text("我的")',
    )
    if (profileNav) {
      await profileNav.click()
      await targetPage.waitForTimeout(2000)
      await targetPage.screenshot({ path: `${SCREENSHOT_DIR}/07-profile-page.png` })
      console.log('  Screenshot: 07-profile-page.png')

      const profileText = await targetPage.evaluate(() => document.body.innerText)
      if (profileText.includes('已连接') || profileText.includes('Connected')) {
        results.passed.push('Connection status shows connected')
        console.log('  PASS: Connection status shows connected')
      } else if (profileText.includes('未连接') || profileText.includes('Disconnected')) {
        results.warnings.push('Connection status shows disconnected')
        console.log('  WARN: Connection status shows disconnected')
      }
    }

    if (consoleErrors.length > 0) {
      console.log(`\n=== All Console Errors (${consoleErrors.length}) ===`)
      for (const e of consoleErrors) console.log(`  ${e}`)
    }
  } catch (error) {
    results.failed.push(`Test execution error: ${error.message}`)
    console.error(`\nFATAL: ${error.message}`)
    console.error(error.stack)
  }

  // Print summary
  console.log('\n========================================')
  console.log('        QA TEST RESULTS SUMMARY')
  console.log('========================================')
  console.log(`\nPASSED (${results.passed.length}):`)
  for (const r of results.passed) console.log(`  + ${r}`)
  if (results.warnings.length > 0) {
    console.log(`\nWARNINGS (${results.warnings.length}):`)
    for (const r of results.warnings) console.log(`  ~ ${r}`)
  }
  if (results.failed.length > 0) {
    console.log(`\nFAILED (${results.failed.length}):`)
    for (const r of results.failed) console.log(`  - ${r}`)
  }
  console.log('\n========================================')
  console.log(
    `Total: ${results.passed.length} passed, ${results.warnings.length} warnings, ${results.failed.length} failed`,
  )
  console.log(`Screenshots saved to: ${SCREENSHOT_DIR}/`)
  console.log('========================================')
}

runQATest()
