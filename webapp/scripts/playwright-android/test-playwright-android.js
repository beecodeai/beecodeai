import { _android as android } from 'playwright'
import { loadConfig } from './config.js'
const config = loadConfig()

async function testAndroidWebView() {
  console.log('Connecting to Android device...')

  try {
    // 获取所有连接的设备
    const devices = await android.devices()
    console.log(`Found ${devices.length} devices`)

    for (const device of devices) {
      console.log(`Device: ${device.serial()}`)

      // 获取所有WebView
      const webviews = await device.webViews()
      console.log(`Found ${webviews.length} webviews`)

      for (const webview of webviews) {
        console.log(`WebView package: ${webview.pkg()}`)

        // 尝试获取页面
        try {
          const page = await webview.page()
          console.log(`Page URL: ${page.url()}`)

          // 截图
          await page.screenshot({
            path: '/home/ubuntu/.ezpanel/bee/dev2/beecodeai-web/tmp/playwright_android_webview.png',
          })
          console.log('Screenshot saved to tmp/playwright_android_webview.png')

          // 查看页面标题
          const title = await page.title()
          console.log(`Page title: ${title}`)

          // 尝试查找输入框
          const inputs = await page.$$('input')
          console.log(`Found ${inputs.length} input elements`)

          // 尝试查找按钮
          const buttons = await page.$$('button')
          console.log(`Found ${buttons.length} button elements`)
        } catch (error) {
          console.error(`Error getting page: ${error.message}`)
        }
      }
    }
  } catch (error) {
    console.error('Error:', error.message)
    console.error('Stack:', error.stack)
  }
}

testAndroidWebView()
