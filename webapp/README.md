# 艺爪编程 (beecodeai)

**指挥你的 AI 编程团队**: 在手机上跟电脑上的AI Agent随时随地沟通。

- 手机上就能看到你的AI Agent在干活、发指令
- 不需要服务器, 不需要云账号, 数据不出你的设备


## 产品

| 组件 | 定位 | 技术 |
|------|------|------|
| **daemon** | 设备端守护进程 | claude-agent-sdk + typescript |
| **app** | 手机客户端 | React + Capacitor + Websocket |

现阶段只实现最核心部分，解决日常开发中与 AI Agent 远程协作的需求。


## 架构

```
手机APP
  │
  │ 局域网IP+端口 → WS 直连
  │
  ▼
daemon (电脑上)
  · AI Agent (Claude Code)
  · 文件系统 / 命令执行 / 终端
```

## 技术栈总览

层面	技术	版本
框架	React	19
构建	Vite	8
语言	TypeScript	~6.0
路由	React Router	v7
UI 组件	shadcn/ui (Radix)	latest
样式	Tailwind CSS	v4
图标	lucide-react	latest
状态	Zustand	v5
Markdown	react-markdown + remark-gfm	latest
代码高亮	shiki	latest

## APK 打包

项目使用 Gradle Product Flavors 区分正式包和测试包，可同时安装在同一台设备上互不冲突。

| Flavor | 包名 (applicationId) | 应用名 |
|--------|----------------------|--------|
| **prod** | `com.beecodeai.app.v5` | 艺爪编程V5 |
| **dev** | `com.beecodeai.app.dev` | 艺爪编程DEV |

包名和应用名由 `src/constants/env.ts`（APP_ENV）和 `build.gradle`（appEnv）统一控制；当前发布环境为 v5。

### 一键打包与上传

`build-apk.sh` 只负责构建。上传路径由环境变量提供、不写入仓库；需要打包并上传时，先 source 开发设备凭据提供的 env 文件，再执行：

```bash
source <credential-env-file>
./scripts/build-and-upload-apk.sh
```

- `APK_UPLOAD_DIR`：上传目录；默认上传时必填。
- `APK_DOWNLOAD_URL`：可选，上传完成后显示下载地址。
- `QA_APK_PROD_DEBUG`、`QA_APK_DEV_DEBUG`：可选，覆盖 prod/dev APK 输出路径。

上传文件名为 `beecodeai-<MMdd-HHmmss>-prod.apk` 和 `beecodeai-<MMdd-HHmmss>-dev.apk`。

### 手动执行各步骤

```bash
npm install --include=dev    # 安装依赖
npx vite build               # 构建 Web 资源
npx cap sync android         # 同步到 Android
cd android && ./gradlew assembleProdDebug assembleDevDebug  # 构建 APK
```

APK 输出路径：
- 正式包: `android/app/build/outputs/apk/prod/debug/app-prod-debug.apk`
- 测试包: `android/app/build/outputs/apk/dev/debug/app-dev-debug.apk`

Capacitor 配置见 `capacitor.config.ts`。Web 资源目录为 `dist`。


## APK 安装

正式包和测试包可以同时安装在同一台设备上，互不冲突。

### 直接 adb

```bash
adb devices                                    # 查看已连接设备

# 正式包
adb install -r android/app/build/outputs/apk/prod/debug/app-prod-debug.apk
adb shell am start -n com.beecodeai.app.v5/com.beecodeai.app.MainActivity
adb uninstall com.beecodeai.app.v5

# 测试包
adb install -r android/app/build/outputs/apk/dev/debug/app-dev-debug.apk
adb shell am start -n com.beecodeai.app.dev/com.beecodeai.app.MainActivity
adb uninstall com.beecodeai.app.dev
```

## 真机调试

前置条件：手机开启 USB 调试（设置 → 开发者选项 → USB 调试）。

```bash
# 1. 连接手机
adb devices

# 2. 安装 APK（以 dev 为例；正式包路径见上面 APK 安装节）
adb install -r android/app/build/outputs/apk/dev/debug/app-dev-debug.apk

# 3. 启动 APP（包名和 flavor 对应：dev→com.beecodeai.app.dev，prod→com.beecodeai.app.v5）
adb shell am start -n com.beecodeai.app.dev/com.beecodeai.app.MainActivity

# 4. Chrome DevTools 调试 WebView
#    打开 chrome://inspect/#devices
#    找到对应包名 → 点击 "inspect"
#    可查看 console 日志、DOM 结构、Network 请求
```

### 日志查看

APP 内置了全局诊断系统，所有 JS console 输出会桥接到 Android logcat（正式包也生效）。

```bash
# 实时查看所有 JS console 输出
adb logcat -s Capacitor/Console:V

# 仅查看错误
adb logcat -s Capacitor/Console:E

# 过滤 Capacitor + Chromium 相关日志
adb logcat -s Capacitor:V Capacitor/Console:V chromium:V
```

### 诊断系统 (`window.__APP_DIAGNOSTICS__`)

APP 内置了全局错误捕获和事件日志系统，可在浏览器 DevTools Console 或 Chrome 远程调试中直接访问：

```js
// 查看所有捕获的错误（含 React 组件栈）
window.__APP_DIAGNOSTICS__.errors

// 查看全部 SDK 事件日志（所有 daemon 通信消息）
window.__APP_DIAGNOSTICS__.getEventLog()

// 清空错误缓冲
window.__APP_DIAGNOSTICS__.clear()
```

每个错误条目包含：
- `type` — 来源：`caught`（ErrorBoundary 捕获）、`uncaught`（未捕获异常）、`recovery`（React 自恢复）、`error-boundary`、`console.error`
- `message` — 错误消息
- `stack` — JS 调用栈
- `componentStack` — React 组件栈（仅 React 错误有）
- `timestamp` — 毫秒时间戳

Playwright E2E 测试中也可通过 `page.evaluate(() => window.__APP_DIAGNOSTICS__)` 读取，详见 `tests/e2e/fixtures.ts`。


## 开发命令汇总

| 操作 | 命令 |
|------|------|
| 安装依赖 | `npm install --include=dev` |
| 开发服务器 | `npm run dev` |
| 类型检查 | `npm run typecheck` |
| 单元测试 | `npm test` |
| E2E 验收测试 | `npm run test:e2e` |
| Lint | `npm run lint` |
| 构建 Web | `npm run build` |
| 同步 Android | `npx cap sync android` |
| 构建正式包 | `cd android && ./gradlew assembleProdDebug` |
| 构建测试包 | `cd android && ./gradlew assembleDevDebug` |

### 本地手工验收环境

本地验收不是单独运行 `npm run dev`。它使用 daemon 提供的隔离 E2E acceptance 环境：为本次运行
创建独立 daemon、数据库和 acceptance seed，并启动 webapp；输出的 Tailscale URL 已携带 `?daemon=`，
可直接在手机或浏览器验收。

```bash
npm --prefix ../daemon run acceptance:server
```

用 `Ctrl+C` 结束手工验收环境。其端口、数据库和进程与日常开发环境隔离。

### 自动化 E2E 验收

```bash
npm run test:e2e
```

该命令同样创建隔离 acceptance 环境，执行 Playwright 后自动清理 daemon、webapp、数据库和日志；
加 `-- --keep-artifacts` 可保留 daemon 日志和数据库排障。UI E2E 不调用 LLM，不需要 API Key；
运行时 LLM acceptance 的凭据要求和失败诊断见
[`../daemon/tests/acceptance/README.md`](../daemon/tests/acceptance/README.md)。
