# 桌面 GUI harness

两层 GUI 自动化：Linux 快速层（xvfb + tauri-driver + WebKitWebDriver）与 Windows 真实层
（tauri-driver + msedgedriver，见提案 §3.8）。复用 `webapp/scripts/appium-ios/` 的
「按需安装 webdriverio」模式。

> Windows 真实层截图来自 **devtools harness 构建**（`BEECODEAI_DEVTOOLS=1` → `--features gui,devtools`），
> 不是生产 setup 包；生产包默认不带 devtools。capability 必须含 `browserName: "wry"`，
> 否则 tauri-driver 不会把 app 交给 msedgedriver 启动（表现为 POST /session 超时、app 从不启动）。

## 前置

Linux：

```bash
sudo apt-get install -y webkit2gtk-driver
cargo install tauri-driver --version 2.0.6 --locked   # 2.1.0 需要 rustc >= 1.90
```

构建被测 app（内嵌 webapp 产物）：

```bash
BEECODEAI_BUILD_ID=<buildId> npm --prefix webapp run build
cd daemon/desktop && cargo build --release --features gui,tauri/custom-protocol --manifest-path src-tauri/Cargo.toml
```

> 必须带 `tauri/custom-protocol`，否则 tauri 的 `dev` cfg 生效、webview 会走 `devUrl` 而不是内嵌产物。

## 运行

```bash
BEECODEAI_GUI_APP="$PWD/daemon/desktop/src-tauri/target/release/beecodeai-desktop" \
BEECODEAI_ENV=t4gui \
BEECODEAI_GUI_SERVER_URL="http://127.0.0.1:<port>" \
BEECODEAI_GUI_EMAIL=... BEECODEAI_GUI_PASSWORD=... \
node daemon/desktop/tests/gui/run.mjs
```

- 不传 `BEECODEAI_GUI_SERVER_URL` 时只截 SetupScreen 与控制面（无业务态）。
- 截图与 report.json 输出到 `artifacts/<runId>/`（gitignore）。
- 当前断言：Setup/登录/业务态唯一 `desktop-nav`；Setup 态任务/我的置灰、本机可点；
  `/desktop` reload 后仍在原状态；768 窄窗与无 body 双滚动条。
- `375` 仅**信息性截图**，不作为通过证据：任务列表 assignee 行有既有移动端截断（非 T4 引入，
  T4 按约束不改业务页）；是否接受由负责人决定。
- **控制面（Linux，需把 daemon 安装到 GUI 可见的 data root）**：在同一 harness 编排里已跑通
  「B3 preflight → 运行中/已连接 → 有效配置码保存并重启 → 停止→已停止 → 启动→运行中 → 重启→运行中 →
  彻底退出（systemd inactive）」；daemon 未安装时控制面显示「需要配置」，不作为通过证据。

## 验收矩阵（T4）

| 层 | 环境 | 覆盖 | 状态 |
|---|---|---|---|
| Linux 快速层 | 真实 acceptance Server seed + xvfb + tauri-driver + WebKitWebDriver + WebdriverIO | 唯一 `desktop-nav`（Setup/登录/业务）；gate 置灰；`/desktop` 与任务详情 last-route reload；768/375 无 body 双滚动条；**控制面 5 态**（B3 preflight / 运行中·已连接 / 有效配置码保存并重启 / 停止 / 启动 / 重启 / 彻底退出，buildId 一致） | **自动断言通过**（只代表 Linux 层） |
| Windows 真实层 | session 1 真机 + **devtools harness 构建**（非生产包） | 控制面「运行中/已连接」、buildId 一致（15424） | **真机截图通过**；WebDriver attach 未跑通 |

**Windows WebDriver attach：未跑通，另立工具任务，T4 不 claim Windows 自动化层通过。**
- 已定位到：Edge 同机同参数能开 CDP 端口；Rust 运行时确认读到 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`；wry 链路无条件透传 `additional_browser_args`；但 Tauri app 的 WebView2 不开调试端口。
- Tauri 2.11.5 未把 config `windows[].additionalBrowserArgs` 接线到 builder；`cargo tree` 单一 wry 0.55.1 / tauri-runtime-wry 2.11.4 / tauri 2.11.5。

**Windows 截图口径**：来自 **devtools harness 构建** 的 app；session 1 内真机 `CopyFromScreen`，**不是** WebDriver 断言。初始路由 env `BEECODEAI_DESKTOP_INITIAL_ROUTE` 仅在该构建注入（`gui/mod.rs` 里 `#[cfg(any(debug_assertions, feature = "devtools"))]`），**生产包绝不注入**。

**Windows 缺口**（随 attach 工具任务或后续 UI 自动化）：业务页、登录、save/stop/start/restart/quit 的真机截图；WebView2 对合成鼠标/键盘输入不响应，交互态未取到。
