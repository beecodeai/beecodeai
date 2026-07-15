import { chromium } from 'playwright'

async function testWebView() {
  console.log('Connecting to WebView via CDP...')

  try {
    // 连接到通过ADB端口转发的WebView
    const browser = await chromium.connectOverCDP('http://localhost:9222')
    console.log('Connected to browser')

    // 获取所有页面
    const contexts = browser.contexts()
    console.log(`Found ${contexts.length} contexts`)

    for (const context of contexts) {
      const pages = context.pages()
      console.log(`Context has ${pages.length} pages`)

      for (const page of pages) {
        console.log(`Page URL: ${page.url()}`)

        // 截图
        await page.screenshot({
          path: '/home/ubuntu/.ezpanel/bee/dev2/beecodeai-web/tmp/playwright_webview.png',
        })
        console.log('Screenshot saved to tmp/playwright_webview.png')

        // 查看页面标题
        const title = await page.title()
        console.log(`Page title: ${title}`)

        // 查看页面内容
        const content = await page.content()
        console.log(`Page content length: ${content.length}`)

        // 尝试查找输入框
        const inputs = await page.$$('input')
        console.log(`Found ${inputs.length} input elements`)

        // 尝试查找按钮
        const buttons = await page.$$('button')
        console.log(`Found ${buttons.length} button elements`)
      }
    }

    // 断开连接（不关闭浏览器）
    browser.disconnect()
    console.log('Disconnected from WebView')
  } catch (error) {
    console.error('Error:', error.message)
  }
}

testWebView()
