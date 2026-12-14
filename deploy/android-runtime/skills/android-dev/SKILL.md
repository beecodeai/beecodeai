---
name: android-dev
description: 在这台安卓手机上做安卓开发：写原生 Java/Kotlin 应用、用 Capacitor 构建跨平台客户端，打包成 APK 并装到真机交付。要开发安卓界面/功能、出 APK、把客户端装到手机上看效果时使用。
---

# 在这台手机上做安卓开发

本技能只管「怎么产出一个 APK、怎么装到真机」；**程序在手机上怎么跑**（分层规则、`pkg` 装工具、静态/动态的差别、DNS 限制）看 `android-runtime` 技能，这里不重复。

三种做法，按需求选：

| 需求 | 做法 | 入口 |
|---|---|---|
| 写个小应用看效果、验证概念 | 原生手工链（aapt2 + javac/kotlinc + d8 + apksigner），不碰 Gradle | `scripts/build-native-apk.sh` |
| 改 beecodeai 客户端（Capacitor） | 前端 + `cap sync` + Gradle/AGP | `scripts/build-capacitor-apk.sh` |
| 原生 Gradle 工程 | 项目自带 wrapper，前端换成你的工程 | `scripts/build-capacitor-apk.sh --skip-web` 里的 Gradle 局部 |

## 一、安装（一次）

装好的技能在 `~/.agents/skills/android-dev/`，脚本没有可执行位，统一用 `sh` 调：

```sh
sh ~/.agents/skills/android-dev/scripts/build-native-apk.sh <工程目录>
```

（在仓库里干活时可直接跑 `./deploy/android-runtime/skills/android-dev/scripts/build-native-apk.sh`，仓库副本带可执行位。）

环境准备：

```sh
pkg install -y openjdk-21 aapt2 d8 apksigner kotlin
```

- `aapt2` 是 Termux 编的 **arm64 原生版**：Google 官方只发 x86_64，装不上；这是唯一能用的来源。
- JDK 用官方 Zulu **linux-aarch64** 包（glibc 版，JIT 可用），直接按路径调用即可；本运行时会自动把 glibc 程序放进兼容层。Termux 的 bionic JDK 开 JIT 会间歇 `Pointer tag ... was truncated` → Abort(134)，只能 `-Xint`，构建慢一倍。
- Android SDK 不用 sdkmanager，直接下官方 zip：`platform-36_r02.zip` + `build-tools_r35_linux.zip`（AGP 8.13 要 **35.0.0**），再手写 `sdk/licenses/android-sdk-license`（内容 `24333f8a63b6825ea9c5514f83c2829b004d1fee`）。`platform`/`build-tools` 里的 jar 与架构无关；原生二进制只有 `aapt2` 要换成 Termux 那份。

首次准备约 700MB（JDK 210MB + SDK 130MB + Gradle/AGP/androidx 约 350MB），之后复用。

`scripts/env.sh` 负责准备这些：JDK 下载解压、SDK 下载、licenses、把 aapt2 换成 arm64 版，然后导出 `JAVA_HOME` / `ANDROID_HOME` / `PATH`。

## 二、原生应用：手工链出 APK

见 `scripts/build-native-apk.sh <工程目录>`，它做六步：

```
aapt2 compile --dir res -o build/res.zip
aapt2 link -o build/base.apk -I android.jar --manifest AndroidManifest.xml build/res.zip --java gen
javac -source 8 -target 8 -bootclasspath android.jar -d build/classes src/**.java gen/**.java   # Kotlin 用 kotlinc
d8 --lib android.jar --min-api 24 --output build/dex build/classes/**.class
(cd build && zip -q -u hello-unsigned.apk classes.dex)
keytool -genkeypair -keystore build/debug.jks -storepass android -keypass android ...   # 首次生成调试签名
apksigner sign --ks debug.jks ... --out hello.apk hello-unsigned.apk
```

最小工程（一个 Activity + 一个布局）实测：环境就绪后 **5.5 秒**出包、12.8KB，装到真机正常。

## 三、Capacitor 跨平台客户端

见 `scripts/build-capacitor-apk.sh --deployment <代号>`（在仓库根目录执行；首次会准备环境、下依赖）。它做：

```
# 不要用 npm run build：node_modules/.bin 里的工具是 #!/usr/bin/env node，
# Android 没有 /usr/bin/env，sh 直接 exec 会报 "tsc: not found"，用 node 显式启动
node node_modules/.bin/tsc -b && node node_modules/.bin/vite build   # 约 60 秒
node node_modules/.bin/cap sync android   # 约 1.5 秒，同步 web 产物与插件
./gradlew assembleStandardDebug   # AGP 出包：干净构建 37 秒
```

必须的三个前提（否则报错都不指向真因）：

1. `gradlew` 用 **bash** 跑：`/system/bin/sh`（mksh）会把带引号的 `-Xmx64m` 原样传出去，java 报「找不到主类 "-Xmx64m"」。
2. `-Pandroid.aapt2FromMavenOverride=<arm64 aapt2>`：否则 AGP 去 Maven 拉 x86_64 的 aapt2。
3. `-Porg.gradle.java.installations.paths=<jdk21>` + `JAVA_HOME` 都指 JDK 21：Capacitor 插件要求 Java 21 toolchain。

包名后缀用 `--deployment <代号>` 指定（必填，`applicationId` 就是 `com.beecodeai.app.<代号>`）。`dev` 不能当客户端代号（它是本地运行时身份），与已装包签名不同会 `INSTALL_FAILED_UPDATE_INCOMPATIBLE`，用任务代号（如 `t45353`）隔离。

## 四、装到真机并交付

安装按 `~/.agents/skills/android-device-control/references/install.md` 判断和操作：先确认当前屏，再按 MIUI/其它系统选择 `adb install` 或设备侧安装器，读屏点按，最后核对包名/版本。不要用固定坐标盲点确认框。

```sh
# 装完启动（不要用 monkey：它没有选择 display 的参数，会把 App 开到用户正在用的屏幕上）
sh ~/.agents/skills/android-device-control/scripts/adb-device.sh shell cmd package resolve-activity --brief <包名>
sh ~/.agents/skills/android-device-control/scripts/adb-device.sh shell am start -n <包名>/<Activity>
vision screenshot --physical  # 存到 ./tmp/screen.png，交付时作为证据（看物理屏）
```

安装失败时按 `android-device-control/references/install.md` 的停止条件处理；小米的 `adb install` 确认框可能在物理屏，不要盲点。

交付边界：
- 交付证据看物理屏（`--physical`）：智能体可能在虚拟屏幕里操作，默认截图不一定是用户看到的屏幕。
- 手工链和 Capacitor 的 debug 变体都是 **debug 签名**，只能自测/验收，不能对外分发。
- 正式分发走仓库 `webapp/scripts/build-android.mjs`（需要签名 env），手机上不跑。
- 手机上 **没有 zipalign**（Termux 源无此包）；debug 安装不需要，上架需要另外解决。

## 五、常见错误对照

| 报错 | 真因 | 处理 |
|---|---|---|
| `Failed to install the following Android SDK packages as some licences have not been accepted` | 缺 `build-tools;35.0.0` 或没写 `licenses/android-sdk-license` | 补目录 + 写 licenses 文件 |
| `Cannot find a Java installation ... languageVersion=21` | 没装 JDK 21 或没传 `org.gradle.java.installations.paths` | 装 JDK 21 并传路径 |
| `invalid source release: 21` | `JAVA_HOME` 还是 17，Gradle 用 17 编译 21 目标 | `JAVA_HOME` 指 JDK 21 |
| `找不到主类 "-Xmx64m"` | 用 mksh 跑 gradlew | `bash gradlew` |
| `Exec format error`（aapt2） | 用了 Maven 的 x86_64 aapt2 | `android.aapt2FromMavenOverride` 指 Termux 的 arm64 版 |
| `INSTALL_FAILED_USER_RESTRICTED` | 小米「USB 安装」关闭或确认框超时 | 按 `android-device-control/references/install.md` 走设备侧安装器；不要盲点物理屏 |
| `INSTALL_FAILED_UPDATE_INCOMPATIBLE` | 与已装包签名不同 | 换 `--deployment` 代号 |

程序在手机上怎么跑、兼容层边界，见 `android-runtime` 技能。
