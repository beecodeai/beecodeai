---
name: android-device-control
description: 在第二块屏幕（虚拟屏幕）里操作这台安卓手机：截图、查看界面、点按、滑动、输入、启动或安装应用。用户要求看手机画面、在手机上点开应用、完成手机上的操作时使用；虚拟屏幕不占用用户正在用的屏幕；ADB 不可用时见 android-script 的 accessibility。
---

# 安卓手机控制

用 `adb` 操作当前这台手机。只认这一台设备；不要连接其他地址、不要重启手机。

所有操作设备的 adb 命令都用 `sh ~/.agents/skills/android-device-control/scripts/adb-device.sh`：它只连 App 记录的当前设备（`~/.beecodeai/adb-target`），不会选到 adb server 里的其它设备。`adb devices` 只用于诊断，不算操作；它可能同时列出这台手机的多个 transport（如 `emulator-5554`、`127.0.0.1:<端口>`），不要按列表挑设备，操作一律用上面的脚本。

## 虚拟屏幕

屏幕操作默认在这台手机的第二块屏幕里做，不占用用户正在用的屏幕。

```sh
screen acquire --timeout 30m   # 取得/占用这块屏；没屏就建
screen release                 # 释放占用，屏保留，下一个 Agent 可以继续用
screen close                   # 关掉屏（结束任务或不再需要时）
screen display-id              # 当前 displayId；包装器自动用，不用手敲
```

- 先 acquire 再操作。display 由脚本自动带，**不要自己加 `-d` / `--display`**。
- acquire 报「被 … 占用」会说明占用者和剩余时间；确认对方不用了再加 `--force`。
- 被接管后自己的命令会报「屏幕已被 … 占用」：停手、告诉用户，不要用 `--force` 抢回。
- 没有虚拟屏、也没加 `--physical` 时，脚本会报「虚拟屏幕没有打开，先运行 screen acquire」，不会落到物理屏；先 acquire 再操作。
- 命令失败就照实报 adb 的错误；自己判断重新 `screen acquire` 还是 `screen close`，不要查状态。
- 报「本机服务未启动」就请用户在本机页启动服务。
- 报「当前系统不支持」就说明原因，问用户是否改用物理屏幕（`--physical`，按下面的提醒先说清、先截图）。
- 锁屏/熄屏时这块屏画面会冻结、点按无效；先请用户解锁。
- 声音会从手机扬声器外放，通知会进状态栏；需要安静时开免打扰。不要禁止自己放媒体：有些任务就是要测媒体 App。

## 设备控制没开时

先跑 `adb devices`；没有 `device` 行就按 `references/device-control.md` 的步骤带用户开启，不要自己猜端口。

## 看屏幕

```bash
vision screenshot             # 第二块屏幕的画面，存到 ./tmp/screen.png
vision screenshot --physical  # 看用户正在用的屏幕（只读，不点按）
vision tree                   # 第二块屏幕的元素树 JSON（找元素/坐标优先用它）
vision tree --physical        # 看用户正在用的屏幕的元素树
vision ocr --image <path>     # 图片里的文字 + 图标候选；可加 --annotate
```

- 找元素、坐标优先用 `vision tree`；截图用于确认画面、颜色、图片。
- 默认取当前任务持有的第二块屏幕；没有虚拟屏时读物理屏；有虚拟屏但被别的任务占用时报「屏幕已被 … 占用」，不会静默读物理屏。只有明确要看用户屏幕时才加 `--physical`。
- `vision screenshot --physical` / `vision tree --physical` 在 ADB 不可用或失败时会改用本机的无障碍服务；输出里的 `source` 说明实际走的哪条路（`adb` / `accessibility` / `virtual`）。无障碍截图受系统限制：安全窗口和息屏只得到黑图，锁屏只能看到锁屏和通知。
- 元素树按 displayId 取（Android 13+ 物理屏是 display 0）；报「当前系统不支持元素树」就用截图 + OCR 兜底。
- 需要图片上的文字，或需要图标的位置：`vision ocr --image`（图片可来自 `vision screenshot`，也可来自任务附件）。
- 截图和 OCR 互不相关，不要写成“先截图、没有再 OCR”的先后关系。
- 图片处理（裁剪/放大/旋转）用 Python + Pillow 现写，不提供 crop 命令。小字/密集文字（列表项、表格、缩小图）先裁目标区域再放大：外扩约 10%，按文字高度放大到约 24–40px（一般 1.5–3 倍）。不知道目标在哪时才整图放大；整图放大 3 倍以上会变差。
- 裁剪放大后仍拿不到文字就报“未找到”，不要猜。
- 屏幕没亮先 `sh ~/.agents/skills/android-device-control/scripts/adb-device.sh shell input keyevent KEYCODE_WAKEUP`；有安全锁时请用户解锁。

## 点按、滑动、输入

```bash
sh ~/.agents/skills/android-device-control/scripts/adb-device.sh shell input tap <x> <y>
sh ~/.agents/skills/android-device-control/scripts/adb-device.sh shell input swipe <x1> <y1> <x2> <y2> <毫秒>
sh ~/.agents/skills/android-device-control/scripts/adb-device.sh shell input text 'hello%sworld'
sh ~/.agents/skills/android-device-control/scripts/adb-device.sh shell input keyevent KEYCODE_BACK
sh ~/.agents/skills/android-device-control/scripts/adb-device.sh --physical shell input tap <x> <y>   # 点用户的屏幕
```

- 一次只做一个会改变页面的动作，做完截图确认，再继续；不要写「点按 → 截图 → 返回」的复合命令。
- 加 `--physical` 就是点用户正在用的屏幕：动手前先说明要做什么、先给截图说明位置；不加 `--physical` 的点按只落在第二块屏幕。
- 点按没反应时，先截图或看元素树确认目标位置，不要连点。
- `input text` 只可靠支持 ASCII，空格写 `%s`；中文见下。
- ADB 不可用时，用 `beanshell` 直接调 `accessibility` 的 Android 原语（getRootInActiveWindow/findAccessibilityNodeInfosByText/performAction/dispatchGesture，见 android-script 技能）；ADB 可用时优先 adb，不要绕开。

## 中文输入

`input text '你好'` 会失败。用 App 的剪贴板通道：

```bash
sh ~/.agents/skills/android-device-control/scripts/type-text.sh '你好，世界'
```

脚本会把文字写进手机剪贴板，再发 `KEYCODE_PASTE`。粘贴前后都用 `vision tree`（或 OCR）读焦点输入框的文本，确认新文字出现。

- 先把光标点进目标输入框（`vision tree` 里 `cls` 是 EditText 的节点，或截图/OCR 找输入框位置）；找不到就先报错，不要写剪贴板。
- 如果脚本报「剪贴板写入失败」，照实报错，不要继续尝试粘贴。
- 脚本成功后没出现新文字：先试 `sh ~/.agents/skills/android-device-control/scripts/adb-device.sh shell input keycombination 113 50`（Ctrl+V），再读一次。
- 仍未出现：不要请用户代粘贴，也不要建议用户自己粘贴。直接报错，至少说明目标 App/字段（包名、类名、bounds）、焦点状态、已试过 `KEYCODE_PASTE` 和 Ctrl+V、剪贴板广播成功但输入框没变化。
- 原因：有些自定义输入框（例如浏览器地址栏）不把系统粘贴键交给标准 Editor；adb 只能注入按键，不能调用目标 App 的 InputConnection，所以没有 adb-only 的替代粘贴方式。系统输入法和无障碍 `performAction(ACTION_SET_TEXT)` 都无效后，这种情况只能报错。
- 需要替换已有内容时，先全选（`sh ~/.agents/skills/android-device-control/scripts/adb-device.sh shell input keycombination 113 29`）再删除，再粘贴。
- ADB 不可用又必须操作物理屏时，用 `beanshell` 直接调 `accessibility` 的 Android 原语：`getRootInActiveWindow`/`findAccessibilityNodeInfosByText` 找节点，再 `performAction(ACTION_*)` 或 `dispatchGesture`；一次只做一个动作，做完截图确认。
- 不要改系统输入法、不要装输入法。ADB 可用时用 adb 做点按/滑动/输入；ADB 不可用时用 `beanshell` 的 `accessibility` 对象操作物理屏（见 android-script 技能），不要混用。

## 启动应用

```bash
# 先查入口 Activity，再用 am start 打开（--display 由脚本自动带）
sh ~/.agents/skills/android-device-control/scripts/adb-device.sh shell cmd package resolve-activity --brief <包名>
sh ~/.agents/skills/android-device-control/scripts/adb-device.sh shell am start -n <包名>/<Activity>
```

不要用 `monkey` 启动：它没有选择 display 的参数，会把 App 开到用户正在用的屏幕上。

`am` 是 Android 的 Activity Manager，只能通过 `adb shell` 调用；在 App 里直接跑会没有权限。不要用 `am broadcast`、`am startservice` 绕过正常界面操作。

## 安装应用

装 APK 前先读 `references/install.md`，按里面的判断和读屏步骤做。要点：

- MIUI/HyperOS 且持有虚拟屏时直接走设备侧安装器；其它系统先 `adb-device.sh install -r <apk>`，`INSTALL_FAILED_USER_RESTRICTED` 不重试，按参考文档转设备侧安装器。
- 设备侧安装器用 `am start` 在当前屏打开；读屏用 `vision tree` / `vision screenshot`，点按用 `adb-device.sh`，不要混用 `uiautomator dump` / `exec-out screencap`。
- 安装页面可能是三段：ICP 备案、MIUI 安全审核（先勾选才能点「继续安装」）、增强防护（点「放弃」）；按页面语义操作，不按按钮颜色和固定次数判断；不确定就截图问用户。
- 装完用 `pm list packages --show-versioncode` 前后对比核对；没有变化不报成功。

装完先查入口 Activity，再用 `am start` 打开：

```bash
sh ~/.agents/skills/android-device-control/scripts/adb-device.sh shell cmd package resolve-activity --brief <包名>
sh ~/.agents/skills/android-device-control/scripts/adb-device.sh shell am start -n <包名>/<Activity>
```

## 边界

- 优先在虚拟屏幕操作；要操作用户正在用的屏幕时，先说清要做什么、建议先截图说明位置，再动手。
- 删除、退出登录、支付、卸载等不可逆操作，先截图并向用户确认。
- 批量操作先 dry-run：列出对象、数量、影响面，确认后再做。
- 不要改系统设置、不要清应用数据、不要卸载或停止用户正在用的应用。
- 结论要分层：App 内、adb shell、系统权限分别是什么状态，各给证据。