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
BEECODEAI_BUILD_ID=<buildId> BEECODEAI_APP_ENV=<deployment> npm --prefix webapp run build
cd daemon/desktop && cargo build --release --features gui,devtools,tauri/custom-protocol --manifest-path src-tauri/Cargo.toml
```

> 必须带 `tauri/custom-protocol`，否则 tauri 的 `dev` cfg 生效、webview 会走 `devUrl` 而不是内嵌产物。
>
> 非 prod 构建验证「本机创建服务器」时，把 `build/install-quick.sh` 复制为可执行文件同目录的 `install-server.sh`（macOS App bundle 放 `Contents/Resources/install-server.sh`，0644），并设置 `BEECODEAI_ENV=<非 prod 代号>`；否则安装入口会提示缺少安装脚本。验收取证时把当次运行用的那份另存为带 buildId 的独立文件（如 `install-server-<buildId>.sh`）再引用：`build/` 下的文件会被后续构建重渲染覆盖。
>
> `npm run test:e2e`（内部先跑 `npm run build`）会用不带 `BEECODEAI_BUILD_ID` 的方式重建 `webapp/dist`；
> 跑完 e2e 后必须重新带 `BEECODEAI_BUILD_ID` 构建 webapp，再 `cargo build`，否则桌面 About 页 buildId
> 为空、复制按钮不渲染，剪贴板断言会失败（T5 实测踩过，且 `| tail` 会掩盖构建失败）。
>
> macOS 没有 WebDriver：devtools/debug 构建可用 `BEECODEAI_DESKTOP_HARNESS_SCRIPT=<绝对路径>` 把本地脚本注入主 WebView，配合既有 `capture_webview` / `save_file` 命令取证；生产构建不编译该分支。

验收证据必须用交付 commit 的干净工作区构建：构建前 `git status` 干净，构建后核对版本行
buildId 的 sha 后缀 = PR head；提交前的工作区补丁构建（POC）只作开发自查，不作验收证据。
buildId 由构建脚本或一条命令生成，不手写：`date -u +%Y%m%d%H%M%S` 与
`git rev-parse --short=12 HEAD` 拼接（`deploy/build-desktop.mjs` 打印的 buildId 同源）。

## 运行

```bash
mkdir -p "$PWD/artifacts/t5-downloads"
BEECODEAI_GUI_APP="$PWD/daemon/desktop/src-tauri/target/release/beecodeai-desktop" \
BEECODEAI_ENV=t4gui \
BEECODEAI_GUI_SERVER_URL="http://127.0.0.1:<port>" \
BEECODEAI_GUI_ACCOUNT=... BEECODEAI_GUI_PASSWORD=... \
BEECODEAI_GUI_CONFIG_CODE=... \
BEECODEAI_GUI_HARNESS_BUILD_ID=<buildId> BEECODEAI_GUI_LIFECYCLE=1 \
BEECODEAI_DESKTOP_HARNESS_SAVE_DIR="$PWD/artifacts/t5-downloads" \
node daemon/desktop/tests/gui/run.mjs
```

- 不传 `BEECODEAI_GUI_SERVER_URL` 时只截 SetupScreen 与控制面（无业务态）。
- 截图与 report.json 输出到 `artifacts/<runId>/`（gitignore）。
- 当前断言：Setup/登录/业务态唯一 `desktop-nav`；Setup 态导航全部可点，进「本机」后点「任务」可回到 Setup；
  `/desktop` reload 后仍在原状态；首启窗口按工作区分支放置（见下）；缩到系统最小后 inner 命中产品 min、
  布局命中 `lg` 断点、无 body 双滚动条。
- 首启窗口三分支（`work_width` = Xvfb 屏宽）：
  - `<1024`：min 收敛到 `work-16`，inner = `work-16`；
  - `[1024,1040)`：产品自动最大化（`_NET_WM_STATE_MAXIMIZED_VERT/HORZ`），inner ≈ `work`（`09-narrow-max-<w>x<h>` 截图）；
    还原用 Set Window Rect（WebDriver 无 unmaximize、openbox 标题栏双击在 GTK CSD 下点不中），断言标题栏在屏内、
    client 宽 1024——position 来自产品 `set_position`（x=-8 是 16px 预算一半），但尺寸由测试显式设置；
    产品 restore 尺寸由 winops `t4-min-size` 在 Windows 覆盖；
  - `>=1040`：inner = `min(1280, work-16)`。
- `BEECODEAI_GUI_SCREEN`（默认 `1280x1024`）传 Xvfb 屏幕：`1280x1024` / `1366x720` / `1093x614` / `911x480`，
  窄带用 `1024x768`；「缩到最小后」期望 min = `min(1024, availWidth-16) × min(640, availHeight-48)`
  （与产品 `FRAME_*_BUDGET` 对齐，只适用于 Linux 层，Windows 由 winops 步骤断言）。WebKitGTK 若
  `outerWidth==innerWidth`（拿不到 WM frame），outer 断言会通过但测不到装饰 → 「Linux 小屏外框可能超出工作区」列为缺口。
  Xvfb openbox 实测 `_NET_WORKAREA = 0,0,1024,768`（无面板、无 strut）；还原的 704 是 harness Set Window Rect 的显式值，不是工作区高。
- `BEECODEAI_GUI_AUTOSTART=1`（配 `BEECODEAI_GUI_APP_ARGS=--autostart`）：断言 `--autostart` 首启无可见主窗口，
  外部再起一个实例后窗口显示、窄带下最大化（消费 `AUTO_MAXIMIZE_PENDING` 哨兵），截图 `11/12-autostart-*`。
  隐藏窗口时 WebKitWebDriver 无法截图，隐藏态只用 xdotool 断言。
- `BEECODEAI_GUI_MIN_ONLY=1`：登录后只跑到最小尺寸断言即结束（抛哨兵复用既有 finally 收尾），只用于小屏回归，不是「少测」的理由。
- **控制面（Linux，需把 daemon 安装到 GUI 可见的 data root）**：在同一 harness 编排里已跑通
  「B3 preflight → 运行中/已连接 → 点「重新配置」后有效配置码保存并重启 → 停止→已停止 → 启动→运行中 → 重启→运行中 →
  停止服务并退出（systemd inactive）」；daemon 未安装时控制面显示「需要配置」，不作为通过证据。
- **T5 桌面平台服务（需 `BEECODEAI_DESKTOP_HARNESS_SAVE_DIR`，仅 devtools 构建生效）**：
  ① 剪贴板：About 点击复制 build id → `xclip` 读回一致；
  ② 诊断导出：真实点击 → 真实文件含注入标记；
  ③ 附件下载：seed 的 `.zip` 附件链接 → action sheet「下载」→ 等固定最终路径 `t5-download.zip`，内容与 fixture 一致且无 `.part` 残留（走 `download_file`）；
  ④ 外链访问网页：seed 指向本地 webapp 的 markdown 链接右键应用内面板（访问网页/复制链接）→「访问网页」拉起系统浏览器新窗口（不再开应用内 link 窗口）；左键仍打开内容区 iframe 预览；文件链接右键面板显示下载/复制链接/复制引用且可关闭；
  ⑤ 图片附件预览：seed 为 64×64 可见图，断言 `img[alt=t5-preview].naturalWidth > 1`；
  ⑥ PDF 导出：点 `.md` 附件 → 预览 → 导出 PDF → 断言原生 GTK 打印对话框出现（锚定 `^打印$`/`^Print$`）→ Escape 关闭后无未处理错误；
  ⑦ 生命周期：`xdotool windowclose` 关主窗口 → 进程存活 + 窗口隐藏，再次启动触发单实例恢复，断言恢复后 webview 有渲染内容。
  取消/失败路径不在自动 harness（`HARNESS_SAVE_DIR` 会跳过保存对话框）：由 `webapp` 单测 mock `tauriInvoke`
  覆盖 `saveLocalText` null/Err、`enqueueDownload` canceled/failed。
  - `BEECODEAI_GUI_HARNESS_BUILD_ID` 只用于校验剪贴板复制内容（不触发 T4 的 daemon buildId 检查）；
    `BEECODEAI_GUI_BUILD_ID` 需要已安装并配置 daemon，否则该 T4 检查会失败。
  - `BEECODEAI_GUI_LIFECYCLE=1` 跑「关闭=托盘 + 单实例恢复」并跳过「停止服务并退出」：隐藏主窗口会让
    WebKitWebDriver 会话失效，两者无法在同一自动化会话内共存（quit 由默认 T4 运行覆盖）。
  - `BEECODEAI_GUI_DIALOG_PROBE=1`：不设 `HARNESS_SAVE_DIR`，点导出触发真实 GTK 保存对话框，
    截图后用 Escape 取消；专门产出原生取消证据。
  - 桌面 PDF 打印走 `print_export_html`（Rust 在独立 webview 上调 wry 的 `print()`）：wry 没有连接
    WebKitGTK 的 `print` 信号，渲染进程的 `window.print()` 不会弹原生对话框。

## 验收矩阵（T4 + T5）

| 层 | 环境 | 覆盖 | 状态 |
|---|---|---|---|
| Linux 快速层 | 真实 acceptance Server seed + xvfb + tauri-driver + WebKitWebDriver + WebdriverIO | 唯一 `desktop-nav`（Setup/登录/业务）；gate 态导航可点、从本机回 Setup；`/desktop` 与任务详情 last-route reload；缩到系统最小（四档 inner 命中 min / `lg` 断点 / 无双滚动条）；**控制面 5 态**（B3 preflight / 运行中·已连接 / 点「重新配置」后有效配置码保存并重启 / 停止 / 启动 / 重启 / 停止服务并退出，buildId 一致） | **自动断言通过**（只代表 Linux 层） |
| Linux 快速层（T5） | 同上 + `xdotool`/`import` 共享同一 Xvfb DISPLAY | 剪贴板读回；诊断导出真实文件；附件下载字节一致且无 `.part`；外链右键面板访问网页拉起系统浏览器、左键打开 iframe 预览；文件右键面板；图片预览 naturalWidth；原生打印对话框 + 取消；关闭=托盘 + 单实例恢复且恢复后有内容 | **自动断言通过**（只代表 Linux 层） |
| Windows 真实层 | session 1 真机 + **devtools harness 构建**（非生产包） | 控制面「运行中/已连接」、buildId 一致 | **真机截图通过**；WebDriver attach 未跑通 |

**Windows WebDriver attach：未跑通，另立工具任务，T4 不 claim Windows 自动化层通过。**
- 已定位到：Edge 同机同参数能开 CDP 端口；Rust 运行时确认读到 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`；wry 链路无条件透传 `additional_browser_args`；但 Tauri app 的 WebView2 不开调试端口。
- Tauri 2.11.5 未把 config `windows[].additionalBrowserArgs` 接线到 builder；`cargo tree` 单一 wry 0.55.1 / tauri-runtime-wry 2.11.4 / tauri 2.11.5。

**Windows 截图口径**：来自 **devtools harness 构建** 的 app；session 1 内真机 `CopyFromScreen`，**不是** WebDriver 断言。初始路由 env `BEECODEAI_DESKTOP_INITIAL_ROUTE` 仅在该构建注入（`gui/mod.rs` 里 `#[cfg(any(debug_assertions, feature = "devtools"))]`），**生产包绝不注入**。

**Windows 缺口**（随 attach 工具任务或后续 UI 自动化）：业务页、登录、save/stop/start/restart/quit 的真机截图；WebView2 对合成鼠标/键盘输入不响应，交互态未取到。**T5 的 Windows 原生保存/打印/系统浏览器对话框同样不 claim**：T4 已证合成输入不工作，T5 只对 Linux 快速层给证据，Windows 原生对话框列为负责人需显式接受的缺口。

**T5 原生对话框证据**：打印对话框在 harness 里真实弹出并用 `import -window root` 截图，Escape 关闭后再断言对话框消失；保存对话框由 `BEECODEAI_GUI_DIALOG_PROBE=1` 单独产出「取消后无新文件、无未处理错误」证据。下载走 `HARNESS_SAVE_DIR` 跳过「选路径」，但保留真实点击 + 真实 `std::fs` 写盘 + 真实文件内容断言。
