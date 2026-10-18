# Windows 真机验收（winops）

用 [winops](https://github.com/guyskk/winops)（Windows UIA + OS 输入 + 截图）在 **win11-test 的 session 1**
里驱动 beecodeai-desktop，做真实桌面验收：T4 控制面/业务页、T5 下载/导出 PDF/外链。
不使用 WebDriver/msedgedriver，也不修改 WebView2 注册表策略。

## 前置

- win11-test：Python 3.11+（本机 3.12）、pywin32/pywinauto/pyautogui/pyperclip/Pillow、VC++ x64 runtime。
- winops 只读引用：把 winops 包拷到 Windows（如 C:\Users\winadmin\winops），脚本用 PYTHONPATH 引用；不要改 winops 仓库。
- session 1 已激活（console winadmin 1；断开用 tscon 1 /dest:console），桌面 unlocked/awake。
- app 可见启动（不要 --autostart，否则窗口在托盘、UIA 找不到）；启动前只结束被测部署的进程（按 %BEECODEAI_APP_EXE% 精确匹配 exe 路径），不要 taskkill /IM 全杀（会误杀 v6 等同镜像部署）。
- 启动 env：WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--force-renderer-accessibility（现有 env→API fold，不改 app）。
- 同一台机器可能有 v6 等其他部署在跑；--title-re 只匹配被测部署（默认 "BeeCodeAI t4gui"）。

## 运行

在 session 1 里经计划任务 /IT 运行（见同目录 run.cmd）。示例：

    @echo off
    powershell -NoProfile -Command "Get-Process beecodeai-desktop -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '%BEECODEAI_APP_EXE%' } | Stop-Process -Force"
    timeout /t 2 /nobreak >nul
    set WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--force-renderer-accessibility
    start "" "%LOCALAPPDATA%\BeeCodeAI-t4gui\beecodeai-desktop.exe"
    timeout /t 16 /nobreak >nul
    set PYTHONPATH=C:\Users\winadmin\winops
    python acceptance.py --phase t5 --out C:\Users\winadmin\winops-acceptance\out\t5 ^
      --app-exe "%LOCALAPPDATA%\BeeCodeAI-t4gui\beecodeai-desktop.exe" ^
      --server-url http://127.0.0.1:39339 --email ... --password ...
    echo EXIT=%ERRORLEVEL%

- T4 增加 --config-code；--app-exe 用于推导 .quit marker（app 安装目录）；--run-entry 默认 "BeeCodeAI t4gui"。
- 探索控件：python acceptance.py --phase dump --out <dir>。

## 产物与判定

- <out>/actions.jsonl：每步 step/action/method/expected/result/before/after/screenshot(size,variance)。
- <out>/NN-*.png：截图；每张保存前过 validate_image，空图/近纯色直接判 fail。
- <out>/run.json：按 expectations.json 的 required/optional 聚合，result=pass|fail + exitCode。
  - required 非 pass（含缺失）→ run.json.result=fail，进程 exit 1；
  - optional 缺失/未实现 → 记 skip，不影响 result。
- 判定优先级：run.json.result 与 exit code 是门禁；截图与 actions.jsonl 是证据。

## 口径

- 主路径：element.raw.invoke()（UIA InvokePattern）/ Element.set_text()（真实点击 + Unicode 键盘）。
- enabled 检查在 invoke 之前、try 之外：disabled 直接 fail，不用坐标点 disabled 按钮。
- 坐标点击仅当 raw.invoke 抛异常时兜底，且 before/after 截图。
- 截图是屏幕区域截图，会被其他窗口遮挡；操作前 activate()。原生对话框单独 find_window + 单独截图。

## 已知坑（实测）

- Windows「另存为」：文件名不是裸 Edit；文件列表的「修改日期」列会被 control_type=Edit / auto_id=1001 误抓。
  可靠路径：dialog.activate() → Keyboard.hotkey("alt","n") 聚焦文件名 → Ctrl+A → Keyboard.type_text(path) → Enter。
- 截图空图：app 窗口被遮挡/最小化时会得到空图；截图前 activate()。
- T4「彻底退出」：工具栏按钮只打开确认框（setQuitOpen(true)）；真正退出是确认框里的「确定退出」。
  等 busy 清空 → raw.invoke("彻底退出") → raw.invoke("确定退出")；验收：app 进程 0 + .quit marker + HKCU Run 删除。
- .quit marker 在安装目录（app_root() = exe 父目录），manual 打开会清除它；验完不要再启动 app。
- T5「导出 PDF」/「访问网页」入口在预览的「更多操作」popover 里，不在工具栏。
- t5-link 走 openLink → open_webview（内嵌窗口）；系统浏览器走 openLinkInBrowser → open_external。
- t5-external-embedded 当前为产品 bug（open_webview 未建窗），记 fail。
- 系统浏览器真实入口：「我的→智能体→验收 CodeBuddy→模型字段→内置模型 tab→登录/切换 CodeBuddy→国内站/国际站」；当前 open_external 未弹出 Edge，属产品 bug，记 fail（不是入口隐藏、不是 skip/gap）。
