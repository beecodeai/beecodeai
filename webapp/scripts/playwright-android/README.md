# Playwright Android WebView 测试

通过 Playwright `_android` API 连接 Capacitor Android WebView，使用标准 Playwright API 测试 APP 内部页面。

## 前置条件

1. 设备通过 USB 连接：`adb devices`
2. APP 已安装并启动（WebView 可被发现）
3. Playwright 已安装：`npm ls playwright`

## 快速开始

### 1. 配置环境

脚本自动从以下位置加载 `.env` 配置（优先级从高到低）：
1. `${BEECODEAI_TASK_DIR}/data-sources/beecodeai-dev-devices.env`（daemon 环境，数据源物化）
2. `scripts/playwright-android/.env`（手动复制）

在 daemon 环境中，数据源分配后会自动物化，无需手动操作。

### 2. 运行测试

```bash
# 基础连接测试 — 查找并连接 WebView
node scripts/playwright-android/test-playwright-android.js

# 连接 daemon 测试 — 自动填写 IP 和端口
node scripts/playwright-android/test-playwright-connect.js

# 完整验收测试 — 8 步 QA 检查
node scripts/playwright-android/test-qa-acceptance.js
```

## 脚本说明

| 脚本 | 用途 |
|------|------|
| `test-playwright-android.js` | 基础连接测试，查找并连接 WebView |
| `test-playwright-connect.js` | 连接 daemon 测试，修改连接地址和端口 |
| `test-playwright-lan.js` | 局域网连接测试 |
| `test-playwright-reload.js` | 页面重新加载测试 |
| `test-playwright-console.js` | 控制台错误检查 |
| `test-playwright-detailed.js` | 详细错误分析 |
| `test-playwright-webview.js` | CDP 连接测试（备用方案） |
| `test-qa-acceptance.js` | 完整验收测试（8 步） |

## 环境变量

脚本通过 `config.js` 加载配置。支持的变量见数据源 `beecodeai-dev-devices`。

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
