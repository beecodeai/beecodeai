# Windows 真机验收（winops）

用 [winops](https://github.com/guyskk/winops)（Windows UIA + OS 输入 + 截图）在 **win11-test 的 session 1**
里驱动 beecodeai-desktop，做真实桌面验收：T4 控制面/业务页、T5 下载/导出 PDF/外链。
不使用 WebDriver/msedgedriver，也不修改 WebView2 注册表策略。

## 前置

- win11-test：Python 3.11+（本机 3.12）、pywin32/pywinauto/pyautogui/pyperclip/Pillow/pypdf、VC++ x64 runtime。
  （pypdf 用于 PDF 落盘断言：raw scan 扫不到压缩后的 /MediaBox 时解析页尺寸。）
- winops 只读引用：把 winops 包拷到 Windows（如 C:\Users\winadmin\winops），脚本用 PYTHONPATH 引用；不要改 winops 仓库。
- session 1 已激活（console winadmin 1；断开用 tscon 1 /dest:console），桌面 unlocked/awake。
- 安装被测 Setup 必须在 session 1 用普通用户运行；不要从 SSH 提权 session 安装。否则安装钩子创建高完整性计划任务，普通权限 app 无法删除/重建，t4 保存配置会失败。
- app 可见启动（不要 --autostart，否则窗口在托盘、UIA 找不到）；启动前只结束被测部署的进程（按 %BEECODEAI_APP_EXE% 精确匹配 exe 路径），不要 taskkill /IM 全杀（会误杀 v6 等同镜像部署）。
- 启动 env：WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--force-renderer-accessibility（现有 env→API fold，不改 app）。
- 同一台机器可能有 v6 等其他部署在跑；--title-re 只匹配被测部署（默认 "艺爪编程T4GUI"）。

## 运行

在 session 1 里经计划任务 /IT 运行（见同目录 run.cmd）。t5 分 Run A/Run B 两次跑，**每次都由 run.cmd 重启 app**；app 进程 env 在启动时固定，harness env 必须 start 前设好，不能在同一进程里先跑 entry 后跑 harness。

    set BEECODEAI_ACCOUNT=... & set BEECODEAI_PASSWORD=...

    rem Run A 真实入口：打印预览证据（不设 harness env）
    set WINOP_PDF_MODE=entry
    run.cmd t5
    rem 产物：out\t5-entry\（run.json / actions.jsonl / 截图）

    rem Run B harness 落盘门禁：run.cmd 在 start 前设 BEECODEAI_DESKTOP_HARNESS_SAVE_DIR
    set WINOP_PDF_MODE=harness
    run.cmd t5
    rem 产物：out\t5-harness\pdf\t5-export.pdf + run.json

- t5/all 必须显式给 `WINOP_PDF_MODE`（entry|harness），否则 run.cmd 直接退出 2（不静默跳过 PDF 门禁）；t4 不需要。
- Run A 启动前 `BEECODEAI_DESKTOP_HARNESS_SAVE_DIR` 必须为空；Run B 必须指向本轮 out（run.cmd 自动设成 `<WINOP_OUT>\pdf`）。
- 也可直接用 acceptance.py，但必须保证 app 本轮启动时已带/不带 `BEECODEAI_DESKTOP_HARNESS_SAVE_DIR`。
- T4 增加 --config-code；--app-exe 用于推导 .quit marker（app 安装目录）；--run-entry 默认 "BeeCodeAI t4gui"（HKCU Run 值名保持内部 ASCII，不随显示名改）。
- `size` 相位（`run.cmd size`）：只验窗口最小尺寸/最大化/还原 + `--autostart` 隐藏/第二实例恢复最大化；不需要 config code、不依赖 daemon。步骤 `t4-min-size` / `t4-autostart` 也串在完整 `t4` 里。产出 `run.json` + `provenance.json`：`harnessSha256`/`appBuildCommit`/`appBuildCommitIsAncestorOfHead`/`scheduledTaskActionRaw` 由 `WINOP_HARNESS_SHA256` / `WINOP_APP_BUILD_COMMIT` / `WINOP_APP_BUILD_COMMIT_IS_ANCESTOR` / `WINOP_SCHEDULED_TASK_ACTION_RAW` env 注入（同 llm 相位）。
- `WINOP_BUILD_ID` 经 run.cmd 传给 `--build-id`，写进 run.json 的 `buildId`；出证据时设成被测 desktop 的 buildId，run.json 才能自证构建。
- `--pdf-mode` 对 `--phase t5/all` 必填：`entry` 只拍打印预览（t5-export-dialog 为 required，t5-export-pdf skip）；`harness` 断言 `<out>/pdf/t5-export.pdf`（t5-export-pdf 为 required，t5-export-dialog skip）。
- Run B 需要产品含 P1a：Windows 下 `BEECODEAI_DESKTOP_HARNESS_SAVE_DIR` 存在时 `print_export_html` 走 WebView2 `PrintToPdf` 写固定 `t5-export.pdf`（A4）；env 未设置的 release 构建 Run B 必 fail，不能当 PDF 证据。
- 探索控件：python acceptance.py --phase dump --out <dir>。

## 只取一段界面证据（WebView2 CDP）

不需要跑完整 t4/t5、只想截某个页面状态（比如某个开关的前后态）时，可以给 app 加 WebView2 调试端口，用 CDP 直接驱动页面，比"计划任务 + 坐标点击"稳：

    set WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222

- 目标列表：`http://127.0.0.1:9222/json`；页面里可以直接查 DOM（元素坐标、`[role=switch]` 状态）。
- 点击用 `Input.dispatchMouseEvent`（mousePressed/mouseReleased）：这是真实输入事件，WebView 会当作用户点击，不受 DPI/窗口位置影响。
- 截图用 `Page.captureScreenshot`：拿到纯 webview 画面，不会被控制台窗口或别的窗口挡住。
- 和 `--force-renderer-accessibility` 可以一起给（同一个 env，空格分隔）。
- host 连不到 127.0.0.1 时先 `ssh -L 9222:127.0.0.1:9222 <机器>` 转发，再在本机驱动。

UIA harness 适合整窗/安装/多步流程；CDP 适合页面内部状态的取证，两者不冲突。

## 产物与判定

- <out>/actions.jsonl：每步 step/action/method/expected/result/before/after/screenshot(size,variance)。
- <out>/NN-*.png：截图；每张保存前过 validate_image，空图/近纯色直接判 fail。
- <out>/run.json：按 expectations.json 的 required/optional 聚合，result=pass|fail + exitCode。
  - required 非 pass（含缺失）→ run.json.result=fail，进程 exit 1；
  - optional 缺失/未实现 → 记 skip，不影响 result。
- 判定优先级：run.json.result 与 exit code 是门禁；截图与 actions.jsonl 是证据。
- 取证用的 `<out>` 保留到验收通过：`actions.jsonl` 是过程记录，不替代逐步截图；送审时内联关键步骤图，验收前不要清 out。

## 口径

- 主路径：element.raw.invoke()（UIA InvokePattern）/ Element.set_text()（真实点击 + Unicode 键盘）。
- enabled 检查在 invoke 之前、try 之外：disabled 直接 fail，不用坐标点 disabled 按钮。
- 坐标点击仅当 raw.invoke 抛异常时兜底，且 before/after 截图。
- 截图是屏幕区域截图，会被其他窗口遮挡；操作前 activate()。原生对话框单独 find_window + 单独截图。
- shot() 先判尺寸/校验再保存；`wait_for` 等不到即 Fail；`wait_rendered` 轮询窗口画面直到稳定（打印预览约 1.7s 才渲染），避免拍到白窗。每次重试重新等。
- per-entity 断言：断言某台 computer 的某行时，截图必须**同屏包含实体头**（名称/ID/在线状态）与目标行；裁剪出的单行不能证明它属于哪台实体。

## 已知坑（实测）

- Windows「另存为」：文件名不是裸 Edit；文件列表的「修改日期」列会被 control_type=Edit / auto_id=1001 误抓。
  可靠路径：dialog.activate() → Keyboard.hotkey("alt","n") 聚焦文件名 → Ctrl+A → Keyboard.type_text(path) → Enter。
- 截图空图：app 窗口被遮挡/最小化时会得到空图；截图前 activate()。
- T4「停止服务并退出」：工具栏按钮只打开确认框（setQuitOpen(true)）；真正退出是确认框里的「确定退出」。
  等 busy 清空 → raw.invoke("停止服务并退出") → raw.invoke("确定退出")；验收：app 进程 0 + .quit marker + HKCU Run 删除。
- .quit marker 在守护进程目录（%LOCALAPPDATA%\BeeCodeAI-<deployment>），manual 打开会清除它；验完不要再启动 app。
- T5「导出 PDF」/「访问网页」入口在预览的「更多操作」popover 里，不在工具栏。
- t5-link 走 openLink → open_webview（内嵌窗口）；系统浏览器走 openLinkInBrowser → open_external。
- t5-external-embedded 判据：期望 URL 从被点的 `t5-link` 元素 value 读（UIA Value=href）；窗口按 app pid + title=host 匹配；Document 文本命中品牌/登录文本（非错误页）。Server root 的错误 JSON（MethodNotFound）判 fail。
- **Windows 打印预览**：`打印导出` 窗口里是 Chromium 打印预览，控件不经 UIA 暴露；release 包里 `harness_save_dir()` 被 cfg 编掉，且产品在 `print_ready` 后约 3s 自动关窗（预览 ~1.7s 才出来，用户只剩约 2.4s）——这是产品缺陷，由 44193 修关窗；因此 PDF 落盘门禁走 P1a harness（`BEECODEAI_DESKTOP_HARNESS_SAVE_DIR` 门控的 WebView2 `PrintToPdf`），真实入口只作对话框截图证据。
- 系统浏览器真实入口：「我的→智能体→验收 CodeBuddy→模型字段→内置模型 tab→登录/切换 CodeBuddy→国内站」。
  - 判据是 **Edge 地址栏(active tab) URL**，不是顶层窗口差集：Edge 已在运行时 open_external 复用窗口、只开新标签，不产生新顶层窗口（44193 漏检）。
  - 国内站 authUrl host=www.codebuddy.cn、path=/login/（2026-10-18 win11-test 实测：Edge 155.0.4283.45 地址栏 + Edge History）。state 每次是新 UUID →「点击前后 URL 不同」是可靠因果信号；detail 记录完整 URL。
  - Edge 地址栏：UIA Edit，name「地址和搜索栏」（本机 auto_id view_1017）；页面 Document 不在 UIA 树，无 Document fallback。新增 msedge 进程多为 --type=renderer，只作佐证（creation time ≥ 点击时间）。
  - 验收环境前置：win11-test 默认浏览器 ProgId = MSEdgeHTM。
- winops 的 UIA/EnumWindows 只能看 **session 1**：ssh 登录落在 session 0（Services），直接 ssh 跑探针看不到 app/Edge 窗口；探针要走计划任务 /IT 进 session 1（与 run.cmd 相同）。

## llm 相位（真实 LLM Provider / 会话逐步验收）

在干净部署 `t4llm` 上，用真实 Provider（credential 1 的 `dskey`/`dsurl_openai`/`dsurl_anthropic`/`dsmodel`）
经桌面 UI 创建自配 Provider、自检三态、编辑 Agent 模型、发起真实会话，并截「实际模型」。

    rem session 1 计划任务 /IT；一次 run.cmd llm 顺序执行全部 step（不要按 step 多次调用）
    set BEECODEAI_SERVER_URL=http://198.51.100.10:19731
    set BEECODEAI_APP_EXE=%LOCALAPPDATA%\BeeCodeAI-t4llm\beecodeai-desktop.exe
    rem 艺爪编程T4LLM（用 \u 转义，避免 cmd 代码页）
    set WINOP_TITLE_RE=\u827a\u722a\u7f16\u7a0bT4LLM
    set WINOP_OUT=<evidence>\llm
    set WINOP_BUILD_ID=<安装后读回的 buildId>
    set BEECODEAI_ACCOUNT=<验收账号>
    set WINOP_SECRETS_FILE=<0600 KEY=VALUE>
    set WINOP_PROVIDER_NAME=<唯一 Provider 名；重名会让「创建」按钮 disabled>
    rem provenance 元数据（可全给；缺省从环境读）
    set WINOP_PRODUCED_BY_TASK_ID=44071
    set WINOP_PRODUCED_BY_SESSION_ID=<44071 session>
    set WINOP_INTEGRATION_HEAD=<构建时 git rev-parse HEAD>
    set WINOP_VERSION=<winops 版本>
    set WINOP_HANDOFF_MANIFEST=<绝对路径 manifest.json>
    set WINOP_ENV_PROCESS_ID=<env pid>
    set WINOP_ENV_STARTED_BY_TASK_ID=44206
    set WINOP_ENV_START_COMMAND=<environment start 命令>
    set WINOP_WEBAPP_URL=<webapp url>
    set WINOP_DAEMON_URL=<daemon url>
    set WINOP_DATABASE_NAME=<db>
    set WINOP_BUILD_ID_HEAD_RAW=<git rev-parse HEAD 原始输出>
    set WINOP_BUILD_ID_READBACK=<version 子命令读回>
    set WINOP_SCHEDULED_TASK_ACTION_RAW=<Get-ScheduledTask ... Actions 原始输出>
    set WINOP_HARNESS_SHA256=<acceptance.py/run.cmd sha256（最终 head 口径）>
    set WINOP_APP_BUILD_COMMIT=<app 构建 commit（buildId 后缀）>
    set WINOP_APP_BUILD_COMMIT_IS_ANCESTOR=true
    set WINOP_VPK_PATH=<预装 vpk 的绝对路径>（构建机按 docs/release-build.md 预装）
    set WINOP_VPK_VERSION=<vpk --help 首行>
    set WINOP_VPK_SHA256=<vpk sha256>
    set WINOP_START_DEPLOYMENT=t4llm
    set WINOP_PREFLIGHT_JSON=<44071 preflight 结果 JSON>
    run.cmd llm

> `WINOP_*` 只用于 provenance 记录，不是 secret；secret 仅在 `WINOP_SECRETS_FILE` 与运行时 env。
> 交接 sha256：`acceptance.py` 以 **PR head 的 git blob（LF）** 为准（`git show <head>:<path> | sha256sum`）；
> `run.cmd` 因 `.gitattributes` 的 `*.cmd text eol=crlf`，以 **checkout 的 CRLF** 为准（`git show <head>:<path> | sed "s/$/\r/" | sha256sum`）。
> win11 上部署对应的同一份内容；run 目录留 `harness-<sha>.txt`（Windows `Get-FileHash` 原始输出）供复核。
> 校准 commit 会再动 `acceptance.py`，被测 app 的 `buildId` 不会变：provenance 里 `appBuildCommit` = buildId 后缀，
> `appBuildCommitIsAncestorOfHead=true` 表明它是最终 head 的祖先；`harnessSha256` 取**最终 head** 的版本。
> 「head ≠ appBuildCommit 后缀」是预期，不是错误。

- `WINOP_SECRETS_FILE`（0600，必填）：`WINOP_PROVIDER_API_KEY`/`BEECODEAI_PASSWORD`/`dsurl_openai`/`dsurl_anthropic`/`dsmodel`。
  run.cmd 在 **app 启动后**用 `for /f` 读入 driver env 并**立即删除**该文件；secret 不进 argv、app 不继承。
  secrets 文件必须在 app 启动前就在 win11 且 ACL 限定（用户 profile 私有）；run.cmd 读后即删，失败路径同样删除。
- 模型 ID 用 `dsmodel` 的**值 M**；自检失败态用 `<M>-nonexistent-check`（网关不存在的 model id，真实 4xx）。
- `llm-selftest-running` 是 optional（点击后快速连拍）；required 进行中证据是 `llm-turn-running`。
- 「回复 + 实际模型」分两张连续截图（会话信息是底部 Drawer，会盖住对话）：`llm-turn-success` + `llm-session-model`。
- `--only <step>` 只用于对**同一个已启动 app** 的单步调试；不作为证据跑接口（run.cmd 每次都重启 app）。
- **密钥安全**：`set_text(secret=True)` 的 log/stdout/异常只记 `<redacted len=N>`；文本产物门禁由 `secret_gate`
  在 run 结束扫描 `actions.jsonl`/`run.json`/`*.log`（PNG 不适用，靠禁点「查看」+ 人工逐张看）。
- `provenance.json` 与 `run.json` 同目录产出；`toolchain.vpk` 记录 pinned vpk 路径/版本/sha256。
- win11 上是**拷贝**而非 git checkout；跑前必须 `sha256sum` 核对 `acceptance.py`/`run.cmd` 与 PR head 一致。
