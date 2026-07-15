import { _android as android } from 'playwright'
import { loadConfig } from './config.js'
const config = loadConfig()

async function getDetailedErrors() {
  console.log('Connecting to Android device...')

  try {
    // 获取所有连接的设备
    const devices = await android.devices()
    console.log(`Found ${devices.length} devices`)

    // 找到我们的APP
    let targetPage = null
    for (const device of devices) {
      console.log(`Device: ${device.serial()}`)

      // 获取所有WebView
      const webviews = await device.webViews()
      console.log(`Found ${webviews.length} webviews`)

      for (const webview of webviews) {
        const pkg = webview.pkg()
        console.log(`WebView package: ${pkg}`)

        // 找到我们的APP WebView
        if (pkg === config.appPkgDev) {
          targetPage = await webview.page()
          console.log(`Found our APP WebView: ${targetPage.url()}`)
          break
        }
      }
      if (targetPage) break
    }

    if (!targetPage) {
      console.error('Could not find our APP WebView')
      return
    }

    // 使用evaluate获取更详细的错误信息
    console.log('\\n=== Getting detailed error info ===')

    // 获取React错误边界信息
    const errorInfo = await targetPage.evaluate(() => {
      const info = {
        url: window.location.href,
        title: document.title,
        bodyText: document.body.innerText,
        scripts: Array.from(document.querySelectorAll('script'))
          .map((s) => s.src)
          .filter((s) => s),
        errors: window.__APP_DIAGNOSTICS__?.errors || [],
        localStorage: {},
        sessionStorage: {},
      }

      // 获取localStorage
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i)
          info.localStorage[key] = localStorage.getItem(key)
        }
      } catch (_e) {
        // localStorage may not be available in some contexts
      }

      // 获取sessionStorage
      try {
        for (let i = 0; i < sessionStorage.length; i++) {
          const key = sessionStorage.key(i)
          info.sessionStorage[key] = sessionStorage.getItem(key)
        }
      } catch (_e) {
        // sessionStorage may not be available in some contexts
      }

      return info
    })

    console.log(`URL: ${errorInfo.url}`)
    console.log(`Title: ${errorInfo.title}`)
    console.log(`Body text: ${errorInfo.bodyText.substring(0, 200)}`)
    console.log(`Scripts: ${errorInfo.scripts.length}`)
    for (const script of errorInfo.scripts) {
      console.log(`  - ${script}`)
    }

    console.log(`\\nErrors: ${errorInfo.errors.length}`)
    for (const error of errorInfo.errors.slice(0, 3)) {
      console.log(`  - ${error.message}`)
      if (error.stack) {
        console.log(`    Stack: ${error.stack.substring(0, 200)}`)
      }
    }

    console.log(`\\nLocalStorage keys: ${Object.keys(errorInfo.localStorage).length}`)
    for (const [key, value] of Object.entries(errorInfo.localStorage)) {
      console.log(`  ${key}: ${value.substring(0, 100)}`)
    }

    console.log(`\\nSessionStorage keys: ${Object.keys(errorInfo.sessionStorage).length}`)
    for (const [key, value] of Object.entries(errorInfo.sessionStorage)) {
      console.log(`  ${key}: ${value.substring(0, 100)}`)
    }

    // 尝试重新加载页面
    console.log('\\n=== Trying to reload page ===')
    await targetPage.reload()
    await targetPage.waitForTimeout(3000)

    // 截图
    await targetPage.screenshot({
      path: '/home/ubuntu/.ezpanel/bee/dev2/beecodeai-web/tmp/after_reload_detailed.png',
    })
    console.log('Screenshot saved to tmp/after_reload_detailed.png')

    // 再次获取错误信息
    const errorInfoAfterReload = await targetPage.evaluate(() => {
      return {
        url: window.location.href,
        errors: window.__APP_DIAGNOSTICS__?.errors || [],
        bodyText: document.body.innerText,
      }
    })

    console.log(`\\nAfter reload:`)
    console.log(`URL: ${errorInfoAfterReload.url}`)
    console.log(`Body text: ${errorInfoAfterReload.bodyText.substring(0, 200)}`)
    console.log(`Errors: ${errorInfoAfterReload.errors.length}`)
  } catch (error) {
    console.error('Error:', error.message)
    console.error('Stack:', error.stack)
  }
}

getDetailedErrors()
