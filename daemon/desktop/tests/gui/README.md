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

- 不传 `BEECODEAI_GUI_SERVER_URL` 时只截 SetupScreen 与控制面。
- 截图与 report.json 输出到 `artifacts/<runId>/`（gitignore）。
- 断言：任意态唯一 `[data-testid="desktop-nav"]`；Setup/登录态任务/我的置灰不可点、本机可点；
  `/desktop` 与业务子路由 reload 后仍在原路由；窗口三段式/窄窗布局。
