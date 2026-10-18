# Playwright Android WebView 测试

通过 Playwright `_android` API 连接 Capacitor Android WebView，使用标准 Playwright API 测试 APP 内部页面。

## 前置条件

1. 设备通过 USB 连接：`adb devices`
2. APP 已安装并启动（WebView 可被发现）
3. Playwright 已安装：`npm ls playwright`

## 快速开始

### 1. 配置环境

将凭证提供的 env 文件复制到脚本目录：

```bash
cp <凭证提供的 env 文件路径> scripts/playwright-android/.env
```

### 2. 运行测试

```bash
# 完整验收测试 — 8 步 QA 检查
node scripts/playwright-android/test-qa-acceptance.js
```

## 环境变量

脚本通过 `config.js` 加载配置。支持的变量见凭证 `beecodeai-dev-devices`。
参考 `.env.example` 了解所需变量。

## 核心 API

```javascript
import { _android as android } from 'playwright'

// 连接设备
const devices = await android.devices()
const device = devices.find(d => d.serial() === serial)

// 获取 WebView
const webviews = await device.webViews()
const webview = webviews.find(wv => wv.pkg() === pkg)
const page = await webview.page()

// 操作页面
await page.click('button:has-text("连接")')
await page.fill('input', 'hello')
await page.screenshot({ path: 'shot.png' })
await page.evaluate(() => document.body.innerText)
```

## 注意事项

- Playwright `_android` API 是实验性功能
- 如果失败，可回退到 uiautomator2（见 `../qa-tests/`）
- 小米设备需要先通过 uiautomator2 解锁屏幕

## 常见问题与技巧

### 截图超时

部分设备（如华为 CLT-AL01）上 `page.screenshot()` 会超时（font loading 卡住），
但 DOM 操作正常。用 adb 截图兜底：

```javascript
import { execSync } from 'node:child_process'
function shot(name) {
  execSync(`adb -s ${DEVICE} exec-out screencap -p > ${SHOTS}/${name}`)
}
```

注意：Chromium 浏览器截图不代表真机效果，真机验证需用 adb screencap。

### 截图全黑：抓到的是别的 tab / 残留 App

`adb exec-out screencap` 全黑时，先用 `adb shell dumpsys window | grep mCurrentFocus` 确认前台窗口，并关掉抢焦点的旧 App（例如残留的 dev 包）；Web 页面要把目标 tab 置前再截，否则可能抓到别的 tab。

### SPA 内导航会清掉瞬时 UI

改密成功 toast 这类内存里的 UI 会被整页重载清掉。验收时用客户端导航（点击 UI，或 `history.pushState` + `popstate`），不要用 `location.href`：整页重载后页面内的 `navigate(-1)` 会触发文档级回退，toast 随之消失。

### Playwright `_android` 连不上较新的 Chrome

实测 Chrome 150 上 `device.launchBrowser()` / `browser.newPage()` 会卡住、`device.open()` 报 FAIL。此时才评估 Chrome DevTools 协议兜底（`adb forward tcp:9222 localabstract:chrome_devtools_remote`，读 `/json` 取目标，用 `Runtime.evaluate` / `Page.captureScreenshot` 驱动）；能用 Playwright 或系统原生能力就不要引入 CDP。

### 虚拟列表渲染（Virtuoso）

`Virtuoso` 等虚拟列表在 `scrollY=0` 时顶部元素不一定已渲染，
需多次显式滚动触发：

```javascript
await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }))
await page.waitForTimeout(2000)
await page.evaluate(() => { window.scrollTo(0, 0); document.documentElement.scrollTop = 0 })
await page.waitForTimeout(3000)
```

### 中心附件链接搜索

`MarkdownRenderer` 会将 `attachment://...` 转换为Server 生成的下载 URL。
搜索附件链接时按**链接文本**而非 `href` 前缀：

```javascript
const link = page.locator('a:has-text("example")').first()
```


## 最终 SHA 验收清单

运行脚本前必须安装由待验收远程 SHA clean checkout 构建的 APK，并设置 `QA_APP_PKG`（最终验收必须为 production 包名）、`QA_SERVER_URL`、`QA_COLLECTION_ID`、`QA_TASK_ID`。核心路径至少覆盖 Server Setup、Computer、Collection、Usage、Memory、Credential/Provider、Task/Session、中心附件；Network 与诊断日志中的业务 HTTP/WS host 必须等于该 Server URL。

## RPC 合同回归

`st9-real-device-ui.mjs` 的 `createFixture` 直接调用 Server RPC。Server 侧集成测试
`server/tests/business/st9-driver-rpc-contract.test.ts` 会把它跑在真实 Server + 临时 PostgreSQL 上，
schema/参数名漂移在这里以真实 RPC 错误失败，不用等到真机验收：

```bash
cd server
npx vitest run tests/business/st9-driver-rpc-contract.test.ts
```

改 `createFixture` 的 RPC 入参后，同步跑该测试与 `npm run test:st9-real-device-ui`。
