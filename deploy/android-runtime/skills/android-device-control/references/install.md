# 安装 APK

装 APK 时按这份文档判断和操作。原则：先读当前屏幕再决定，不盲点坐标；读屏、点按、截图都落在同一块屏。

下文 `adb-device.sh` 指：

```sh
sh ~/.agents/skills/android-device-control/scripts/adb-device.sh
```

## 前置

- 先跑 `adb-device.sh shell getprop ro.build.version.sdk` 确认设备在线；连不上按 `SKILL.md` 的「设备控制没开时」处理。
- `screen display-id --json` 看当前虚拟屏和 holder：holder 不是本任务时先停手，按 `SKILL.md` 的占用说明处理；没有 `displayId` 就 `screen acquire`。安装器要开在当前屏。
- 设备亮屏、解锁；需要时 `adb-device.sh shell input keyevent KEYCODE_WAKEUP`，有密码/图案锁请用户解锁，不要猜。
- 确认 APK 文件存在：`test -f <apk>`。

## 先判断走哪条路

- MIUI/HyperOS（`adb-device.sh shell getprop ro.miui.ui.version.name` 有值）且当前持有虚拟屏：直接走「设备侧安装器」。小米的 `adb install` 确认框可能在物理屏，不要等、不要点。
- 其它情况：先试一次 `adb install -r <apk>`。
  - 输出 `Success`：跳到「核对」。
  - 输出含 `INSTALL_FAILED_USER_RESTRICTED`：不要重试；有虚拟屏就走「设备侧安装器」，没有虚拟屏就先 `screen acquire`，不要自动点物理屏。
  - 其它错误：原样报告 adb 输出，停止；不要用设备侧安装器掩盖签名、包名冲突、APK 损坏等问题。

## 设备侧安装器

1. 记录安装前包列表：

   ```sh
   adb-device.sh shell pm list packages --show-versioncode > ./tmp/packages-before.txt
   ```

2. 推到设备：

   ```sh
   adb-device.sh push <apk> /sdcard/Download/adb-install-<唯一名>.apk
   ```

   `<唯一名>` 用时间戳或随机串，避免覆盖别的安装包。

3. 在当前屏打开系统安装器：

   ```sh
   adb-device.sh shell am start -a android.intent.action.VIEW \
     -d file:///sdcard/Download/<唯一名>.apk \
     -t application/vnd.android.package-archive
   ```

   `am start` 会自动带虚拟屏 `--display`，不要自己加。

4. 读屏：

   ```sh
   vision screenshot --out ./tmp/install-1.png
   vision tree
   ```

   元素树没有文字时用 `vision ocr --image ./tmp/install-1.png`。

   先确认是安装器页面：能看到应用名、版本、安装来源、备案/安全提醒等；看不到就截图报告，不要点。

5. 找按钮：

   - 只找安装器页面里代表「继续/安装」的主按钮，通常是底部整行按钮。
   - 文案可能是「继续安装」「安装」「Install」「仍要安装」；不要假设一定是某一个。
   - 不要点广告/推荐卡片里的「安装」，不要点「取消安装」「退出」「Cancel」。
   - 不确定哪个是主按钮，就截图问用户。

6. 点按：

   ```sh
   adb-device.sh shell input tap <x> <y>
   ```

   一次只点一个；点完重新 `vision screenshot` + `vision tree`，确认页面变了再继续。

   - 正常小米是两次：ICP 备案提醒 → MIUI 安装确认。
   - 最多点三次；还没有结束就停，截图报告。
   - 读不到按钮、页面变错、锁屏、出现账号/登录/权限页：停，不要继续点。

7. 等安装结束：页面消失/显示安装完成，或等 2-3 秒后再核对。

## 核对

- 再取一次包列表：

  ```sh
  adb-device.sh shell pm list packages --show-versioncode > ./tmp/packages-after.txt
  ```

  对比前后：包新增，或同名包的 versionCode 变化，算安装成功。
- 也可以用 `pm path <包名>` 或 `dumpsys package <包名> | grep -E 'versionName|lastUpdateTime'` 核对。
- 没有变化就报告「未检测到安装结果」，附截图和最后一份元素树；不要报成功。
- 成功后删掉临时 APK：`adb-device.sh shell rm -f /sdcard/Download/<唯一名>.apk`。失败保留，方便排查。

## 边界

- 读屏用 `vision tree` / `vision screenshot`，不要用 `uiautomator dump` / `exec-out screencap`：它们读/截物理屏，和虚拟屏的点按不是同一块屏。
- 不要点物理屏。要操作物理屏先说明并征得用户确认；`--physical` 只用于用户明确同意的情况。如果安装器出现在物理屏、虚拟屏看不到，不要点物理屏；截图问用户，或征得同意后用 `--physical`。
- 没有虚拟屏（Android 12 及以下，或没有 `screen acquire`）时，先 `screen acquire`；系统不支持虚拟屏时，按 `SKILL.md` 的说明征得用户同意再用 `--physical`，不要自动点。
- 不要改系统设置、不要登录小米账号、不要开无障碍、不要装输入法。
- 旧的 `adb-install.sh` 已移除；升级后的设备上可能残留，不要调用，按本文档做。
- 只处理单个 APK；split APK / `.apks` 不支持，遇到时报告，不要猜着装。
- 安装器页面可能有广告/推荐；只点主按钮。
