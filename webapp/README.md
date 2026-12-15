# 艺爪编程 (beecodeai)

**指挥你的 AI 编程团队**: 在手机上跟电脑上的AI Agent随时随地沟通。

- 手机上就能看到你的AI Agent在干活、发指令
- 通过自托管 BeeCodeAI Server 管理多台电脑和中心业务数据


## 产品

| 组件 | 定位 | 技术 |
|------|------|------|
| **daemon** | 设备端接入器 | TypeScript + 多引擎适配（Claude Code / Codex / OpenCode / Qwen 等） |
| **app** | 手机客户端 | React + Capacitor + WebSocket |


## 架构

```
手机 APP
  │ HTTP / WebSocket（唯一 Server URL）
  ▼
BeeCodeAI Server
  · 中心 Task / Session / Memory / Collection / Credential / Attachment
  · 按 Computer / Session 身份路由本机操作
  ▼
目标电脑 daemon
  · AI Runtime / Git / 文件 / 资源
```

Webapp 不保存或访问 daemon URL，也不在 Server 失败后直连电脑。

## APK 打包

客户端只有一个包身份：包名 `com.beecodeai.app.<代号>`，应用名 `艺爪编程<代号大写>`（`prod` 例外，固定「艺爪编程」）。Gradle 只有 `edition` 一个维度，不再有第二个「测试包」。

代号不能是 `dev`（本地运行时身份）；`acceptance` 是普通代号，验收包可以用它，也可以用任务号（`t<任务号>`）。

| edition | 包名 (applicationId) | 应用名 |
|---------|----------------------|--------|
| **standard** | `com.beecodeai.app.<代号>` | 艺爪编程<代号大写>（prod → 艺爪编程） |
| **server**（手机服务端版） | `com.beecodeai.app.<代号>.server` | 艺爪编程主机 |

非 prod 的 applicationId 必须带部署代号；手机服务端版再加 `.server`。构建不得写死包名或注入空代号。

包名和应用名由打包参数 `--deployment <代号>` 注入：`src/constants/env.ts` 的 APP_ENV 与 Gradle `beecodeaiDeployment` 同源。

### 统一构建

正式全量构建在仓库根目录执行；只构建 APP 可使用 `node deploy/build-app.mjs --deployment <代号>`：

```bash
node deploy/build-all.mjs
```

该命令为全部产品生成同一个 Build ID，输出包括双架构 Server 镜像、当前 Daemon/Desktop 制品和一个 Android APK：

```text
build/server-artifacts/<buildId>/
build/beecodeai-server-amd64.docker
build/beecodeai-server-arm64.docker
build/app/beecodeai-app-android.apk
dist/build-info.json
dist/release/
```

手机服务端版（内置 Server 的 APK）默认不跟跑 `build-all`；发布时用 `--with-app-server --assets-dir <目录>` 同批产出（同一 buildId），见 [release-build.md](../docs/release-build.md)。单独做开发包：

```bash
# 独立开发包（不含桌面安装入口）
node deploy/build-app-server.mjs --deployment prod --without-artifacts
```

它需要一份离线运行时资产（Termux 包、Pi 归档、Meilisearch 产物；体积与文件数以 `packages.lock.json` 为准），默认读本机全局缓存
`~/.cache/beecodeai/android-runtime`，准备步骤见 [deploy/android-runtime/README.md](../deploy/android-runtime/README.md)。
产物在 `build/app-server/`。

Server/Web 不再作为独立 `dist/server`、`dist/webapp` 产品目录输出。APK 内的版本页显示该构建的 Build ID；Gradle `versionName` 也是同一个 Build ID，所以系统「应用信息」页和 App 关于页看到的是同一个串。`versionCode` 由 Build ID 的时间戳派生（UTC 分钟数），只是 Android 判断升级用的技术字段。Web 与 APP 共用 Vite `base: '/'`；Capacitor 从 `http://localhost/` 加载 APK 内资源。

`webapp/scripts/build-apk.sh` 是供 `deploy/build-all.mjs` 调用的模块内部构建脚本，需要显式传入 `BEECODEAI_BUILD_ID`、`--deployment <代号>` 和 `--output`，不是另一套正式构建入口。

### 复制到内部共享目录

先完成统一构建，再复制生成的 APK：

```bash
set -a; source <credential-env-file>; set +a
cd webapp
./scripts/build-and-upload-apk.sh
```

- `APK_UPLOAD_DIR`：已有内部共享目录，必填；
- `APK_DOWNLOAD_URL`：可选，仅用于打印下载地址。

复制脚本读取根 `dist/build-info.json`，保留 APK 的 Build ID 文件名，不重新构建或按本地时间改名。

### 模块内排查

需要单独排查 Android 构建时，可从 Webapp 目录使用与总入口相同的 Build ID：

```bash
BEECODEAI_BUILD_ID=20260816125546-2596f075393f \
  ./scripts/build-apk.sh --deployment v6 --output ../dist/app
```

脚本依次执行 production Web 构建、`npx cap sync android` 和 `./gradlew clean lintStandard<变体> assembleStandard<变体> -PbeecodeaiDeployment=<代号> -PbeecodeaiLintNewApiOnly`；变体由代号决定：`prod` 是 Release（用固定密钥签名，见 [正式制品构建与安装](../docs/release-build.md)），其它代号是 Debug（可调试）。产物是 `../dist/app/beecodeai-app-android.apk`。

构建入口会先跑 NewApi lint：新增一条调用高于 minSdk 的 API 就让构建失败（例如 `InputStream.transferTo` 要 API 33，低版本真机启动即崩）。门禁只查 NewApi，其它 lint 问题不挡构建；完整 lint 报告用 `./gradlew lint`（或 `lintStandardDebug` 等具体变体任务）生成，失败详情在 `android/app/build/reports/lint-results-<变体>.{txt,html,xml}`。


## APK 安装

装哪个代号就装哪个包，同一台设备上不同代号互不冲突（包名不同）。

```bash
adb devices                                    # 查看已连接设备
adb install -r build/app/beecodeai-app-android.apk
adb shell am start -n com.beecodeai.app.<代号>/com.beecodeai.app.MainActivity
adb uninstall com.beecodeai.app.<代号>
```

验收时用任务号或 `acceptance` 构建，避免覆盖设备上正在用的正式包：不同代号包名不同，只有同名代号的新旧构建会互相覆盖。

## iOS 打包与运行

iOS 工程位于 `webapp/ios`，最低系统版本为 iOS 15。开发机需要完整 Xcode（不能只有 Command Line Tools），并先完成 Xcode License、首次启动组件和 iOS Simulator Runtime 安装。

```bash
cd webapp

# 构建 Web、同步 Capacitor，并生成无签名 Simulator App
# --deployment <代号> 与 Android 同一规则：prod →「艺爪编程」，其余 →「艺爪编程<代号大写>」；不传默认 prod
npm run ios:build:simulator -- --deployment prod

# 只同步 Web 和原生插件（同样支持 --deployment）
npm run ios:sync -- --deployment prod

# 用 Xcode 打开工程
npm run ios:open
```

App 显示名与 bundle id 都随 `--deployment` 生成：`BEECODEAI_APP_NAME` 注入 `Info.plist` 的 `CFBundleDisplayName`，bundle id（`com.beecodeai.app.<代号>`）经 `PRODUCT_BUNDLE_IDENTIFIER` 注入 `CFBundleIdentifier`，与 `capacitor.config.ts` 的 `appId` 同源。`project.pbxproj` 两个 configuration 都带默认值（`艺爪编程` / `com.beecodeai.app.prod`），避免直接 Xcode 运行时为空。

Simulator 产物位于：

```text
ios/App/build/Build/Products/Debug-iphonesimulator/App.app
```

### 免费安装到自己的 Mac 或 iPhone

在自己的 Apple Silicon Mac 或 iPhone 上开发运行不需要购买 Apple Developer Program。使用普通 Apple Account 登录 Xcode 后，Xcode 会提供免费的 Personal Team，用于个人设备测试：

1. 执行 `npm run ios:sync` 和 `npm run ios:open`。
2. 在 Xcode → Settings → Accounts 添加自己的 Apple Account。
3. 选择项目的 App target → Signing & Capabilities，保持 Automatically manage signing 开启，并把 Team 选择为自己的 Personal Team。
4. 如果 Xcode 提示 Bundle Identifier 已被占用，将 `com.beecodeai.app.<代号>` 改成自己账号下唯一的标识；该本地签名值不应提交到仓库。
5. 在运行目标中选择 `My Mac（Designed for iPad/iPhone）`，或者通过 USB/Wi-Fi 连接并选择已启用开发者模式的 iPhone，然后执行 Product → Run。Xcode 会为所选设备创建开发签名、安装并启动 App。

仓库不保存任何开发者的 Team ID、证书或 provisioning profile，因此其他开发者可以各自选择自己的 Personal Team。免费 Personal Team 的 provisioning profile 在 Mac 和 iPhone 上都只有 7 天有效期；到期后需要重新用 Xcode 构建和安装，不能作为一次安装后长期使用的分发方案。Apple 还将免费账号限制为同时注册 10 个 App ID，以及每个平台 3 台测试设备。它适合个人开发使用，不提供 App Store、TestFlight 或对其他用户分发能力。

未登录 Apple Account 时，单纯的 ad-hoc 签名不能替代这条流程：iOS App on Mac 仍要求 provisioning profile。原始 `iphoneos/App.app` 也不能作为普通 macOS App 直接复制到 `/Applications` 后启动。

付费 Apple Developer Program 只在 TestFlight、App Store 或向其他用户分发时需要。使用付费或组织账号发布时，在 Signing & Capabilities 选择相应 Apple Development Team，并通过 Product → Archive 生成发布归档。签名身份、证书和 provisioning profile 均不提交到仓库。

iOS 保持与 Android/Web 相同的用户自托管 Server 合同，支持 HTTP/HTTPS 和 WS/WSS。`Info.plist` 的 ATS 与本地网络用途说明覆盖 WKWebView 和原生附件下载。

附件下载在 iOS 使用 File Transfer 保存到 App Documents，并通过 Files 暴露：

```text
文件 → 在我的 iPhone/iPad 上 → 艺爪编程<代号大写>
```

其他 App 使用系统文件选择器上传时可以选中这些附件。同名下载生成 `文件名 (1).ext`，不覆盖已有用户文件；Android 继续保存到公共「下载」目录。

## 真机调试

前置条件：手机开启 USB 调试（设置 → 开发者选项 → USB 调试）。

```bash
# 1. 连接手机
adb devices

# 2. 安装 APK（路径见上面 APK 安装节）
adb install -r ../dist/app/beecodeai-app-android.apk

# 3. 启动 APP（包名 = com.beecodeai.app.<代号>）
adb shell am start -n com.beecodeai.app.<代号>/com.beecodeai.app.MainActivity

# 4. Chrome DevTools 调试 WebView
#    打开 chrome://inspect/#devices
#    找到对应包名 → 点击 "inspect"
#    可查看 console 日志、DOM 结构、Network 请求
```

prod 包已关闭 WebView 远程调试，且构建为不可调试（`debuggable=false`）；`chrome://inspect`、`run-as` 都不可用。需要真机调试请安装非 prod 代号的包（如 `t<任务号>`、`acceptance`）。

### 日志查看

APP 内置了全局诊断系统。所有包都关闭 Capacitor 插件日志（`android.loggingBehavior: none`），既不桥接 console，也不输出插件入参/结果（避免 human session token 等凭据进日志）。需要日志时用 `chrome://inspect`（仅非 prod 包可调试；prod 包已关闭 WebView 调试且不可调试，无法远程读取 console 和 `window.__APP_DIAGNOSTICS__`）。

```bash
# 只过滤 Capacitor + Chromium 的系统日志（不含页面 console）
adb logcat -s Capacitor:V chromium:V
```

### 诊断系统 (`window.__APP_DIAGNOSTICS__`)

APP 内置了全局错误捕获和事件日志系统，可在浏览器 DevTools Console 或 Chrome 远程调试中直接访问：

```js
// 查看所有捕获的错误（含 React 组件栈）
window.__APP_DIAGNOSTICS__.errors

// 查看全部 SDK 事件日志（Server HTTP/WS 消息）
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
| Fake Server E2E | `npm run test:e2e` |
| 启动本地三模块验收环境 | `npm run acceptance:local` |
| 本地验收 Runner 自测 | `node --test tests/e2e/process-tree.test.mjs tests/e2e/system-boundaries.test.mjs ../deploy/acceptance/tests/local-environment.test.mjs` |
| 真实三模块浏览器验收 | `npm run acceptance:webapp-e2e` |
| Lint | `npm run lint` |
| 构建 Web | `npm run build` |
| 同步 Android | `BEECODEAI_APP_ENV=<代号> npx cap sync android` |
| 构建标准版包（调试） | `cd android && ./gradlew assembleStandardDebug -PbeecodeaiDeployment=<代号>` |
| 构建手机服务端版包（调试） | `cd android && ./gradlew assembleServerDebug -PbeecodeaiDeployment=<代号>` |
| 构建对外分发的包 | `node deploy/build-app.mjs --deployment prod`（Release 变体 + 四个签名环境变量，见 [正式制品构建与安装](../docs/release-build.md)） |
| 同步 iOS | `npm run ios:sync -- --deployment <代号>` |
| 构建 iOS Simulator App | `npm run ios:build:simulator -- --deployment <代号>` |
| Xcode 打开 iOS 工程 | `npm run ios:open` |

APK 门禁只在构建入口（`build-apk.sh` / `build-app.mjs`）里跑；直接调 gradle 时若要对齐门禁，加 `lintStandardDebug`/`lintServerDebug` 与 `-PbeecodeaiLintNewApiOnly`。

### 本地手工验收环境

本地验收环境由 deploy 的 `deploy/acceptance/bin/beecodeai-runtime-test.mjs environment start` 统一驱动真实 Server、Daemon 和 Webapp（Webapp 以子进程调用，不 import）：

```bash
npm run acceptance:local
```

本地验收会创建临时 PostgreSQL 库；宿主机先按 [开发指南](../docs/development.md) 的「测试凭据」加载 PostgreSQL credential（`set -a; source <env>; set +a`），否则 `db:provision` 会报 `PG_DATABASE_URL is required`。

命令使用随机 loopback 端口，输出本轮 Webapp、Server、Daemon URL 和父进程 PID。按 Ctrl-C 或向该 PID 发送 `SIGTERM` 会停止本轮全部子进程并删除临时数据。

环境就绪后默认自动播种一组可直接查看的示例数据：4 个 Model Provider、全部 Runtime Agent、1 个 fixture 代码库（已置顶）与覆盖 Git / 本地路径的示例代码库、示例凭证与清单（含多库清单）、第二团队一个「临时目录」库与临时目录任务，以及覆盖置顶/进行中/待办/已关闭的示例任务。未提供 LLM 密钥时使用明确标注的占位 Provider（页面数据完整，但不能真实运行 Session）；需要真实运行 Agent 时传入 0600 的验收 env 文件：

```bash
npm run acceptance:local -- --acceptance-env-file=/secure/acceptance.env
```

需要空环境（不播种）时使用 `--no-seed`。交互模式还会输出一条 `Login:` 登录链接，其 hash 参数 `acceptance_account` / `acceptance_password` 仅供验收环境预填账号（打开链接即预填，点一次即可登录）；`--defer-computer` 机器模式不输出该行。Runner 的参数、网络边界、进程清理与顶层模块边界回归通过下面的命令执行（含 deploy 侧环境测试；夜间 `webapp:e2e-unit` 与 deploy 阶段分别跑同一批文件）：

```bash
node --test tests/e2e/process-tree.test.mjs tests/e2e/system-boundaries.test.mjs ../deploy/acceptance/tests/local-environment.test.mjs
```

Webapp 只连接一个完整 Server URL。首次打开在 Setup 输入地址，或在测试启动前写入当前环境的 `SERVER_URL` storage key。Server 健康检查固定为 `POST /api/server/health`，Computer 业务固定为 `POST /api/computer/{action}`；不存在 Daemon URL 或失败 fallback。

真实三模块的浏览器用户场景由 `tests/e2e/run-real-environment-e2e.mjs` 编排：

```bash
npm run acceptance:webapp-e2e
```

该命令需要 0600 的验收 Provider env 文件；它先通过 Webapp UI 创建 Computer，把 Computer ID 交回环境启动 Daemon、播种示例数据，再运行其余真实场景，最后复用同一进程组清理合同。

### 自动化 E2E 验收

```bash
PLAYWRIGHT_BASE_URL=http://127.0.0.1:<webapp-port> \
PLAYWRIGHT_SERVER_URL=http://127.0.0.1:<fake-server-port> \
npx playwright test tests/e2e/computers.spec.ts
```

Computer E2E 使用只实现 Server health 与 Computer allowlist 的 fake Server，并校验所有业务请求 host/path。完整多模块路径由当前单元/路由回归与最终 SHA Android QA 覆盖；fake Server 只实现被测试的最小 route，不复制未改旧 API。
