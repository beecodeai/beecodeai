import { _android as android } from 'playwright'
import { loadConfig } from './config.js'
const config = loadConfig()

async function reloadAndTest() {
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

    // 截图查看当前状态
    await targetPage.screenshot({
      path: '/home/ubuntu/.ezpanel/bee/dev2/beecodeai-web/tmp/before_reload.png',
    })
    console.log('Screenshot saved to tmp/before_reload.png')

    // 点击重新加载按钮
    console.log('Clicking reload button...')
    const reloadButton = await targetPage.$('button:has-text("重新加载")')
    if (reloadButton) {
      await reloadButton.click()
      console.log('Reload button clicked')
    } else {
      console.log('Reload button not found, trying alternative...')
      // 尝试其他选择器
      const buttons = await targetPage.$$('button')
      for (const button of buttons) {
        const text = await button.textContent()
        if (text?.includes('重新加载')) {
          await button.click()
          console.log('Reload button clicked')
          break
        }
      }
    }

    // 等待页面加载
    console.log('Waiting for page to load...')
    await targetPage.waitForTimeout(5000)

    // 截图查看重新加载后的状态
    await targetPage.screenshot({
      path: '/home/ubuntu/.ezpanel/bee/dev2/beecodeai-web/tmp/after_reload.png',
    })
    console.log('Screenshot saved to tmp/after_reload.png')

    // 查看当前页面
    console.log(`Current URL: ${targetPage.url()}`)

    // 查看页面标题
    const title = await targetPage.title()
    console.log(`Page title: ${title}`)

    // 查看页面内容
    const content = await targetPage.content()
    console.log(`Page content length: ${content.length}`)

    // 尝试查找输入框
    const inputs = await targetPage.$$('input')
    console.log(`Found ${inputs.length} input elements`)

    // 尝试查找按钮
    const buttons = await targetPage.$$('button')
    console.log(`Found ${buttons.length} button elements`)

    // 查找页面中的文本
    const textContent = await targetPage.evaluate(() => document.body.innerText)
    console.log(`Page text: ${textContent.substring(0, 500)}`)
  } catch (error) {
    console.error('Error:', error.message)
    console.error('Stack:', error.stack)
  }
}

reloadAndTest()
