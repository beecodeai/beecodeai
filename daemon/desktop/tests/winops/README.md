# Windows 真机验收（winops）

用 [winops](https://github.com/guyskk/winops)（Windows UIA + OS 输入 + 截图）在 **win11-test 的 session 1**
里驱动 \`beecodeai-desktop\`，做真实桌面验收：T4 控制面/业务页、T5 保存/导出 PDF/外链。
不使用 WebDriver/msedgedriver，也不修改 WebView2 注册表策略。

## 前置

- win11-test：64 位 Python 3.11+（本机 3.12）、\`pywin32/pywinauto/pyautogui/pyperclip/Pillow\`（本机已装）、
  VC++ 2015-2022 x64 runtime。
- winops **只读引用**：把 \`winops/\` 包拷到 Windows（如 \`C:\Users\winadmin\winops\`），脚本用
  \`PYTHONPATH\` 引用；不要修改 winops 仓库。
- **session 1** 已激活（\`console winadmin 1\`；断开时 \`tscon 1 /dest:console\`），桌面 unlocked/awake。
- app **可见**启动（不要 \`--autostart\`，否则窗口在托盘、UIA 找不到）；启动前 \`taskkill /IM beecodeai-desktop.exe /F\`。
- 启动 env：\`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--force-renderer-accessibility\`（现有 env→API fold，不改 app）。
- winops 设 Per-Monitor V2：UIA rect / 鼠标坐标 / 截图统一物理像素。

## 运行

在 session 1 里经计划任务 \`/IT\` 运行（示例 \`run.cmd\`）：

\`\`\`bat
@echo off
taskkill /IM beecodeai-desktop.exe /F >nul 2>&1
timeout /t 2 /nobreak >nul
set WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--force-renderer-accessibility
start "" "%LOCALAPPDATA%\\BeeCodeAI-t4gui\\beecodeai-desktop.exe"
timeout /t 12 /nobreak >nul
set PYTHONPATH=C:\\Users\\winadmin\\winops
python C:\\Users\\winadmin\\winops-acceptance\\acceptance.py --phase t4 --out C:\\Users\\winadmin\\winops-acceptance\\out\%%RUNID\%% --server-url http://127.0.0.1:<port> --email ... --password ... --config-code ...
echo EXIT=%%ERRORLEVEL%%
\`\`\`

探索控件（新增步骤时用）：

\`\`\`
python acceptance.py --phase dump --out <dir>
\`\`\`

## 产物

\`<out>/\`：\`actions.jsonl\`（每步 step/action/method/expected/result/before/after）、\`NN-*.png\`（截图）、\`run.json\`。
截图逐一人工核对（版本行 buildId、状态文案、按钮 disabled、弹窗内容）。

## 口径

- 主路径：\`element.raw.invoke()\`（UIA InvokePattern）/ \`Element.set_text()\`（真实点击 + Unicode 键盘）。
- 坐标点击仅兜底：before/after 截图，状态未变记 \`failed\`。
- T5 的 Windows 原生打印 UI 先枚举窗口/控件：能 UIA 就自动化，否则坐标 + PDF 文件校验；
  确实无法自动化才标「手工 + 负责人接受」。


## 已知坑（实测）

- **Windows「另存为」**：文件名不是裸 Edit；文件列表里的「修改日期」列会被 `control_type=Edit` / `auto_id=1001` 误抓。
  可靠路径：`dialog.activate()` → `Keyboard.hotkey("alt","n")` 聚焦文件名 → `Ctrl+A` → `Keyboard.type_text(path)` → `Enter`（原生对话框接受 SendInput）。
- **截图空图**：app 窗口被遮挡/最小化时 `Window.screenshot()` 可能得到空图；每次操作前 `activate()`（必要时 `maximize()`），并对对话框单独截图。
- **T4「彻底退出」**：工具栏按钮只打开确认框（`setQuitOpen(true)`）；真正退出是确认框里的「确定退出」。
  流程：等 busy 清空 → `raw.invoke("彻底退出")` → `raw.invoke("确定退出")`。**不要用坐标 real_click 点 disabled 按钮**。
  验收：app 进程 0 + quit marker 存在 + daemon/task 不在 Running + HKCU Run 已删（任务残留是正常的，quit 只 stop 不 uninstall）。
- **T5「导出 PDF」/「访问网页」**：不在预览工具栏，在 `aria-label="更多操作"` 触发的 Popover 里；
  流程：`raw.invoke("更多操作")` → 等 popover → `raw.invoke("导出 PDF")`（外链同理 `访问网页`）。
