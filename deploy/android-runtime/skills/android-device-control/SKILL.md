---
name: android-device-control
description: 通过 adb 操作这台安卓手机：截图、查看界面、点按、滑动、输入、启动或安装应用。用户要求看手机画面、在手机上点开应用、完成手机上的操作时使用。
---

# 安卓手机控制

用 `adb` 操作当前这台手机。只认这一台设备；不要连接其他地址、不要重启手机。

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
- 屏幕没亮先 `adb shell input keyevent KEYCODE_WAKEUP`；有安全锁时请用户解锁。

## 点按、滑动、输入

```bash
adb shell input tap <x> <y>
adb shell input swipe <x1> <y1> <x2> <y2> <毫秒>
adb shell input text 'hello%sworld'
adb shell input keyevent KEYCODE_BACK
```

- 一次只做一个会改变页面的动作，做完截图确认，再继续；不要写「点按 → 截图 → 返回」的复合命令。
- 点按没反应时，先确认屏幕状态和目标位置，不要连点。
- `input text` 只可靠支持 ASCII，空格写 `%s`；中文见下。

## 中文输入

`input text '你好'` 会失败，这台设备也没有可用的剪贴板命令。先用 ASCII 或让用户自己输入；需要程序化中文输入时，先看有没有可用的输入法或剪贴板能力，不要改系统输入法。

## 启动应用

```bash
# 不知道入口 Activity 时，按包名打开桌面入口
adb shell monkey -p <包名> -c android.intent.category.LAUNCHER 1

# 需要打开指定页面时
adb shell cmd package resolve-activity --brief <包名>
adb shell am start -n <包名>/<Activity>
```

`am` 是 Android 的 Activity Manager，只能通过 `adb shell` 调用；在 App 里直接跑会没有权限。不要用 `am broadcast`、`am startservice` 绕过正常界面操作。

## 边界

- 删除、退出登录、支付、卸载等不可逆操作，先截图并向用户确认。
- 批量操作先 dry-run：列出对象、数量、影响面，确认后再做。
- 不要改系统设置、不要清应用数据、不要卸载或停止用户正在用的应用。
- 结论要分层：App 内、adb shell、系统权限分别是什么状态，各给证据。
