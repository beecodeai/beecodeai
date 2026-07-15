# Playwright Android WebView 测试

通过 Playwright `_android` API 连接 Capacitor Android WebView，使用标准 Playwright API 测试 APP 内部页面。

## 前置条件

1. 设备通过 USB 连接：`adb devices`
2. APP 已安装并启动（WebView 可被发现）
3. Playwright 已安装：`npm ls playwright`

## 快速开始

### 1. 配置环境

将数据源提供的 env 文件复制到脚本目录：

```bash
cp <数据源提供的 env 文件路径> scripts/playwright-android/.env
```

### 2. 运行测试

```bash
# 完整验收测试 — 8 步 QA 检查
node scripts/playwright-android/test-qa-acceptance.js
```

## 环境变量

脚本通过 `config.js` 加载配置。支持的变量见数据源 `beecodeai-dev-devices`。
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
