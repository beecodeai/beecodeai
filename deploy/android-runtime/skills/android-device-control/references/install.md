# 安装 APK

装 APK 时按这份文档判断和操作。原则：先读当前屏幕再决定，不盲点坐标；读屏、点按、截图都落在同一块屏。

设备控制可用时走下面的 adb 流程；不可用时走「没有设备控制时」。

下文 `adb-device.sh` 指：

```sh
sh ~/.agents/skills/android-device-control/scripts/adb-device.sh
```

## 先判断通道

- 设备控制可用：`adb-device.sh shell getprop ro.build.version.sdk` 能返回 SDK → 按下面的 adb 流程。
- 设备控制不可用（报「设备控制未连接」、`adb devices` 没有 `device` 行）→ 跳到「没有设备控制时」。

## 前置（设备控制可用时）

- 先跑 `adb-device.sh shell getprop ro.build.version.sdk` 确认设备在线；连不上按 `SKILL.md` 的「设备控制没开时」处理。
- `screen display-id --json` 看当前虚拟屏和 holder：holder 不是本任务时先停手，按 `SKILL.md` 的占用说明处理；没有 `displayId` 就 `screen acquire`。安装器要开在当前屏。
- 设备亮屏、解锁；需要时 `adb-device.sh shell input keyevent KEYCODE_WAKEUP`，有密码/图案锁请用户解锁，不要猜。
- 确认 APK 文件存在：`test -f <apk>`。

## 先判断走哪条路

- MIUI/HyperOS（`adb-device.sh shell getprop ro.miui.ui.version.name` 有值）且当前持有虚拟屏：直接走「设备侧安装器」。小米的 `adb install` 确认框可能在物理屏，不要等、不要点。
- 其它情况：先试一次 `adb-device.sh install -r <apk>`。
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
     -d file:///sdcard/Download/adb-install-<唯一名>.apk \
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

   小米的安装流程可能有三段：ICP 备案提醒 → MIUI 安全审核确认 → 增强防护。不要按固定次数判断，按当前页面语义走。

5. 按页面语义操作（不要按颜色判断）：

   - **ICP 备案页**（「未查询到此应用的 ICP 备案信息」）：点「继续安装」。蓝色高亮的「退出」是中止，不要点。
   - **MIUI 安全审核页**（「安全提醒」「该应用未经小米安全审核」）：先勾选「已了解此应用未经安全检测」；勾选前「继续安装」是灰的、点不动。勾完确认「继续安装」可用，再点。
   - **增强防护页**（「开启增强防护，阻拦风险应用」）：点「放弃」继续安装；蓝色高亮的「开启并退出」是中止，不要点。
   - 不要点广告/推荐卡片里的「安装」。
   - 不确定当前是哪个页面、或哪个操作是继续，就截图问用户。

6. 执行动作：

   ```sh
   adb-device.sh shell input tap <x> <y>
   ```

   - 勾选框：点勾选框或旁边的文字；点完截图确认复选框变成勾选状态，并且「继续安装」从灰变可用。`vision tree` 目前没有 `checked` 字段，不要用它判断。
   - 按钮：点按钮中心。
   - 一次只做一个动作；做完重新 `vision screenshot` + `vision tree`，确认页面变了再继续。
   - 不按固定次数判断完成；按页面状态走：还有可操作的勾选框/继续/安装/放弃就继续，同一页面连续两次读不到可操作项就停，截图报告。
   - 锁屏、页面变错、出现账号/登录/权限页：停，不要继续点。

7. 等安装结束：页面消失/显示安装完成后再核对；不要刚拉起或刚点完就查包。没有变化先等 5-10 秒再查一次，仍没有就按「核对」报告。

## 没有设备控制时

Android 14+ 用 `beanshell` 拉起系统安装器；安装确认由用户在手机上完成，不需要 adb。Android 10-13 没有 beanshell，见第 6 条。

1. 确认 APK 和包名：

   ```sh
   aapt2 dump badging <apk> | grep -E '^package:|^launchable-activity:'
   ```

   记下 `package: name=` 和入口 Activity。没有 aapt2 就用构建脚本输出的包名。

2. 用 `beanshell` 把 APK 复制到 App 缓存，再用 FileProvider 拉起系统安装器。代码按 `android-script` 技能「安装 APK」的示例，只改 APK 路径和包名：

   - `apk = new File(cwd, "<apk>")`，换成 APK 的实际路径（相对 `cwd` 或绝对路径都行）；
   - 复制到 `context.getCacheDir()`；
   - `FileProvider.getUriForFile(context, context.getPackageName() + ".fileprovider", cache)`；
   - `Intent.ACTION_VIEW` + `application/vnd.android.package-archive` + `FLAG_GRANT_READ_URI_PERMISSION | FLAG_ACTIVITY_NEW_TASK`。

3. 确认安装页面真的出现：App 在后台时 `context.startActivity` 会被 BAL 拦截，什么都不会发生；没有 adb 时 Agent 也拉不起来 App，不要让 Agent 自己切前台。能读屏就用 `vision`/无障碍看当前窗口；读不到就问用户「手机上有没有出现安装页面」。没出现就请用户点通知或手动切回 App，用户回来后重跑第 2 步；确认出现后再告诉用户「安装页面已打开，请点继续安装」。最多等 2 分钟；不要拉起 2-3 秒就查包。

4. 用 PackageManager 核对：`pm.getPackageInfo("<包名>", 0)` 能取到，且 `versionCode`/`lastUpdateTime` 是新的，才算成功；取不到就报「未检测到安装结果」，附用户看到的状态，不要报成功。

5. `canRequestPackageInstalls()` 是系统里「允许本 App 安装未知应用」的开关，不是静默安装开关。返回 false 时，安装流程里系统会弹出「是否允许 <App 名> 安装应用」：点「允许」当场授权并继续安装，点「禁止安装」中止（系统可能再引导去设置）。所以 false 也要拉起安装器，不要提前跳到设置页，也不要替用户点系统对话框。

6. Android 10-13 没有 beanshell：如实说明「设备控制不可用时不能自动安装」，请用户手动安装；不要用 adb 或无障碍绕过。

7. 看不到屏幕（无障碍也没开）就问用户当前页面；不要猜坐标点。

## 核对（设备控制可用时）

- 没有设备控制时不要跑这里的 adb 命令：用「没有设备控制时」第 4 步的 `pm.getPackageInfo` 核对，有没有装上、versionCode 以它为准。
- 再取一次包列表：

  ```sh
  adb-device.sh shell pm list packages --show-versioncode > ./tmp/packages-after.txt
  ```

  对比前后：包新增，或同名包的 versionCode 变化，算安装成功。
- 也可以用 `pm path <包名>` 或 `dumpsys package <包名> | grep -E 'versionName|lastUpdateTime'` 核对。
- 没有变化就报告「未检测到安装结果」，附截图和最后一份元素树；不要报成功。
- 成功后删掉临时 APK：`adb-device.sh shell rm -f /sdcard/Download/adb-install-<唯一名>.apk`。失败保留，方便排查。没有设备控制时删掉 App 缓存里的 `install.apk`。

## 边界

- 读屏用 `vision tree` / `vision screenshot`，不要用 `uiautomator dump` / `exec-out screencap`：它们读/截物理屏，和虚拟屏的点按不是同一块屏。
- 按文字和页面语义选操作，不按颜色：这台机上蓝色高亮的是「退出 / 开启并退出」中止，灰色才是「继续安装 / 放弃」。
- 不要点物理屏。要操作物理屏先说明并征得用户确认；`--physical` 只用于用户明确同意的情况。如果安装器出现在物理屏、虚拟屏看不到，不要点物理屏；截图问用户，或征得同意后用 `--physical`。
- 没有虚拟屏（Android 12 及以下，或没有 `screen acquire`）时，先 `screen acquire`；系统不支持虚拟屏时，按 `SKILL.md` 的说明征得用户同意再用 `--physical`，不要自动点。
- 不要改系统设置、不要登录小米账号、不要装输入法。安装/点按优先用 ADB；ADB 不可用时按「没有设备控制时」用 FileProvider + `Intent.ACTION_VIEW`，拉起前告诉用户包名和用途，由用户在系统安装器上确认。
- 只处理单个 APK；split APK / `.apks` 不支持，遇到时报告，不要猜着装。
- 安装器页面可能有广告/推荐；只点主按钮。
