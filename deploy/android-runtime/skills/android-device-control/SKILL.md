---
name: android-device-control
description: 通过 adb 操作这台安卓手机：截图、查看界面、点按、滑动、输入、启动或安装应用。用户要求看手机画面、在手机上点开应用、完成手机上的操作时使用。
---

# 安卓手机控制

用 `adb` 操作当前这台手机。只认这一台设备；不要连接其他地址、不要重启手机。

所有操作设备的 adb 命令都用 `sh ~/.agents/skills/android-device-control/scripts/adb-device.sh`：它只连 App 记录的当前设备（`~/.beecodeai/adb-target`），不会选到 adb server 里的其它设备。`adb devices` 只用于诊断，不算操作；它可能同时列出这台手机的多个 transport（如 `emulator-5554`、`127.0.0.1:<端口>`），不要按列表挑设备，操作一律用上面的脚本。

## 设备控制没开时

先跑 `adb devices`；没有 `device` 行就按 `references/device-control.md` 的步骤带用户开启，不要自己猜端口。

## 看屏幕

```bash
vision screenshot            # 存到 ./tmp/screen.png
vision tree                  # 界面节点 JSON
vision ocr --image <path>    # 图片里的文字 + 图标候选；可加 --annotate
```

- 需要节点/坐标：`vision tree`，点 `bounds` 中心。
- 需要图片上的文字，或需要图标的位置：`vision ocr --image`（图片可来自 `vision screenshot`，也可来自任务附件）。
- 三条命令互不相关，不要写成“先查树、没有再 OCR”的先后关系。
- 图片处理（裁剪/放大/旋转）用 Python + Pillow 现写，不提供 crop 命令。小字/密集文字（列表项、表格、缩小图）先裁目标区域再放大：外扩约 10%，按文字高度放大到约 24–40px（一般 1.5–3 倍）。不知道目标在哪时才整图放大；整图放大 3 倍以上会变差。
- 裁剪放大后仍拿不到文字就报“未找到”，不要猜。
- 屏幕没亮先 `sh ~/.agents/skills/android-device-control/scripts/adb-device.sh shell input keyevent KEYCODE_WAKEUP`；有安全锁时请用户解锁。

## 点按、滑动、输入

```bash
sh ~/.agents/skills/android-device-control/scripts/adb-device.sh shell input tap <x> <y>
sh ~/.agents/skills/android-device-control/scripts/adb-device.sh shell input swipe <x1> <y1> <x2> <y2> <毫秒>
sh ~/.agents/skills/android-device-control/scripts/adb-device.sh shell input text 'hello%sworld'
sh ~/.agents/skills/android-device-control/scripts/adb-device.sh shell input keyevent KEYCODE_BACK
```

- 一次只做一个会改变页面的动作，做完截图确认，再继续；不要写「点按 → 截图 → 返回」的复合命令。
- 点按没反应时，先确认屏幕状态和目标位置，不要连点。
- `input text` 只可靠支持 ASCII，空格写 `%s`；中文见下。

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
- 原因：有些自定义输入框（例如浏览器地址栏）不把系统粘贴键交给标准 Editor；adb 只能注入按键，不能调用目标 App 的 InputConnection，所以没有 adb-only 的替代粘贴方式。系统输入法/无障碍被排除后，这种情况只能报错。
- 需要替换已有内容时，先全选（`sh ~/.agents/skills/android-device-control/scripts/adb-device.sh shell input keycombination 113 29`）再删除，再粘贴。
- 不要改系统输入法、不要装输入法、不要开无障碍。

## 启动应用

```bash
# 不知道入口 Activity 时，按包名打开桌面入口
sh ~/.agents/skills/android-device-control/scripts/adb-device.sh shell monkey -p <包名> -c android.intent.category.LAUNCHER 1

# 需要打开指定页面时
sh ~/.agents/skills/android-device-control/scripts/adb-device.sh shell cmd package resolve-activity --brief <包名>
sh ~/.agents/skills/android-device-control/scripts/adb-device.sh shell am start -n <包名>/<Activity>
```

`am` 是 Android 的 Activity Manager，只能通过 `adb shell` 调用；在 App 里直接跑会没有权限。不要用 `am broadcast`、`am startservice` 绕过正常界面操作。

## 安装应用

```bash
sh ~/.agents/skills/android-device-control/scripts/adb-install.sh <apk>
```

小米手机上 `adb install` 会弹「USB 安装提示」，**约 10 秒不点就自动拒绝**（返回 `INSTALL_FAILED_USER_RESTRICTED`）。脚本会：

- 后台执行 `adb install -r`，同时每 0.3 秒读一次界面节点；
- 只在读到「继续安装」时点它的 bounds 中心，其它情况一概不点（不盲点坐标）；
- 点击前后各存一张截图（脚本最后一行会打印目录），事后可核对是不是真的点掉了；
- 安装失败时原样输出 adb 的错误，并说明「确认框没出现」还是「装了但失败」。

不要自己写 `sleep 3 && input tap x y`：坐标随机型/语言/分辨率变化，而且确认框有时间窗，盲点很容易点空。

装完按名字启动：

```bash
sh ~/.agents/skills/android-device-control/scripts/adb-device.sh shell monkey -p <包名> -c android.intent.category.LAUNCHER 1
```

## 边界

- 删除、退出登录、支付、卸载等不可逆操作，先截图并向用户确认。
- 批量操作先 dry-run：列出对象、数量、影响面，确认后再做。
- 不要改系统设置、不要清应用数据、不要卸载或停止用户正在用的应用。
- 结论要分层：App 内、adb shell、系统权限分别是什么状态，各给证据。
