# 桌面 GUI harness

两层 GUI 自动化：Linux 快速层（xvfb + tauri-driver + WebKitWebDriver）与 Windows 真实层
（tauri-driver + msedgedriver，见提案 §3.8）。复用 `webapp/scripts/appium-ios/` 的
「按需安装 webdriverio」模式。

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
  `/desktop` 与任务详情子路由 reload 后仍在原状态；768/375 窄窗与无 body 双滚动条。
- **未覆盖**（需 daemon 安装到 GUI 可见的 data root）：控制面「运行中/已连接」、start/stop/restart 成功、
  成功保存配置码、彻底退出。这些在 daemon 未安装时显示「需要配置」，不作为通过证据。
