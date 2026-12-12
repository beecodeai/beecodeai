# 正式制品构建与安装

客户部署手册见 [deployment-runbook.md](./deployment-runbook.md)。本文件是**内部**构建、打包与发布说明，不进客户离线包。

## 构建入口

全新 checkout 先按 lock file hydrate 依赖；构建过程不会代替安装依赖：

    npm --prefix webapp ci
    (cd daemon && bun install --frozen-lockfile)
    (cd server && bun install --frozen-lockfile)
    npm --prefix deploy/acceptance ci

全量构建：

    node deploy/build-all.mjs

默认部署代号 `prod`。构建产物只服务当前 build，不再按部署代号拆多套服务端包。发布构建要求工作区干净；本地 POC 可加 `--allow-dirty`。

代号规则：部署代号不能是 `dev`（本地运行时身份，数据根在仓库 `data/`）；`acceptance` 是普通代号，服务端、APP、桌面都能用。验收环境的数据根由 `BEECODEAI_DIR` 指定，不占用 `~/.beecodeai-acceptance`。

Windows 首次安装器依赖 Velopack vpk。vpk 是构建机的预装工具，构建只从 `PATH` 解析，不自动安装、不写工作区；版本必须等于 `daemon/desktop/src-tauri/Cargo.toml` 的 `velopack` pin，找不到或版本不符直接失败。

前置：dotnet 8（用户级安装时设置 `DOTNET_ROOT`），并把 vpk 所在目录加进 `PATH`。预装：

    dotnet tool install --global vpk --version <Cargo.toml 的 velopack pin>

演示环境可加 `--skip-windows-desktop` 跳过 Setup；这种构建不能用于正式离线包。

Server 镜像架构由 `--server-arch` 决定，缺省 `all`（= `amd64,arm64`，与改动前的固定行为一致），取值 `all`、`amd64`、`arm64` 或逗号组合：

    node deploy/build-all.mjs                            # 正式发布：默认双架构
    node deploy/build-all.mjs --server-arch amd64        # 部署构建：只出 amd64，省掉 arm64 的装配与镜像导出

Server 镜像是**装配式**：`build-all` 先在宿主构建 `webapp/dist`（Windows 桌面 / APK / 镜像共用一次）与 `build/server-dist`，镜像只 `COPY`，容器内不再编译。所以两个架构耗时接近（16 核实测 arm64 58s、amd64 60s；改动前 arm64 要 453s，因为它会在 QEMU 下重跑 web 构建与 bun 打包）。`--server-arch amd64` 省的是 arm64 的装配与一次镜像导出。正式发布/离线包必须包含 arm64，只构单一架构时 `deploy/release.mjs` 会因缺归档明确失败。

薄入口（与全量构建复用同一实现）：

    node deploy/build-server.mjs          # 只构建基础镜像（不含 /dl）；先在宿主产 server-dist 与 webapp/dist 再装配
    bun deploy/build-daemon.mjs --target windows-x64
    node deploy/build-desktop.mjs --deployment prod
    node deploy/build-desktop.mjs --deployment t123 --platform macos-arm64   # 本机 ad-hoc DMG（仅 macOS arm64 宿主；代号不能是 dev）
    node deploy/build-app.mjs --deployment prod
    node deploy/build-app-server.mjs --deployment prod --artifacts build/server-artifacts/<buildId>   # 手机服务端版（见下节）

macOS 桌面安装包只做本机开发/验收：ad-hoc 签名、不公证，拷到别的 Mac 会被 Gatekeeper 拦截；正式分发需要 Developer ID 与公证，不在当前构建链路。前置依赖 `npm --prefix daemon/desktop ci`（Tauri CLI）。

桌面端「一键安装服务器」的安装脚本来源：prod 构建运行时从正式站点下载；非 prod 构建在打包时把 `build/install-quick.sh` 复制为包内 `install-server.sh`（Windows/Linux 与可执行文件同目录，macOS 放 `Contents/Resources` 并设为 0644），运行时直接读取。非 prod 的 `build-desktop` 与 `build-all` 会在桌面打包前生成该脚本（prod 桌面不需要）；直接调用 `daemon/desktop/scripts/build-windows.mjs`/`build-macos.mjs` 时需先自行生成。

Daemon target：`linux-x64`、`linux-arm64`、`windows-x64`、`macos-x64`、`macos-arm64`。Linux/macOS target 用 `cargo zigbuild` 构建 headless host 并注入 `BEECODEAI_BUILD_ID`；工具链缺失明确失败。构建开始会清 `build/`、`dist/release`、`dist/acceptance` 并重写 `dist/build-info.json`。

## 构建缓存

Rust 编译与 Android 解包缓存放宿主机目录，跨任务工作区复用。它们不在 Docker 构建缓存里：本构建机 `daemon.json` 的 `defaultKeepStorage` 为 10GB，Docker 构建缓存会被同机其它构建挤掉，表现就是构建时间忽然从 3 分钟变成 7 分钟。

| 缓存 | 位置 | 由谁写 |
| --- | --- | --- |
| Windows 桌面（cargo registry / MSVC CRT / target） | `~/.cache/beecodeai/desktop-windows/` | `build-windows.mjs`（`build-desktop`、`build-all` 调用） |
| Linux、macOS 宿主二进制 target | `~/.cache/beecodeai/desktop-hosts/target/` | `build-daemon`、`build-all` |
| 手机服务端版解包（Termux prefix、sysroot） | `~/.cache/beecodeai/android-runtime-build/` | `--with-app-server` |
| 手机服务端版运行归档的基线帧（第三方资产已压好的那一帧） | `~/.cache/beecodeai/android-runtime-build/runtime-archive/` | `build-app-server`；未命中时压一次，约 245 s |

- 日志会打印每项缓存是「命中」还是「首次」；Windows 工具链镜像只在本地没有时 `docker pull`。
- 清理：没有构建在运行时删目录即可，没有别处引用——`rm -rf ~/.cache/beecodeai/desktop-windows ~/.cache/beecodeai/desktop-hosts ~/.cache/beecodeai/android-runtime-build`。首次构建重新下载与编译，会明显更慢。
- 共享 target 时 cargo 只按源文件 mtime 判断新旧，所以构建前会把桌面端 Rust 源码的 mtime 刷到当前时间（`deploy/cargo-cache.mjs`）：新工作区里源码的 mtime 可能比缓存里的产物旧，不刷新会被误判成「没改过」，复用别的构建的产物。
- Rust 共享编译目录用 `python3` 标准库调用系统文件锁，锁只覆盖刷新源码时间、编译和复制制品；构建进程结束会自动释放。
- Android 解包缓存先写临时目录、收尾完成后再原子改名发布：发布后的目录不再被任何构建修改或删除；两个工作区同时冷启动同一份缓存时先到先得，另一个复用。sysroot 缓存键包含仓库内的 `/etc` 模板内容，只改模板也会重建。
- 运行归档的基线帧也是同一套原子发布，键是基线 tar 的内容 sha256：升运行时资产（或改 patchelf/sysroot 模板）后第一次构建会重压一次（约 245 s，与不缓存时相同），之后每次打包不再重压这 622 MiB。

## Android 签名

对外分发的 APK 必须用固定密钥签名。Android 只认签名一致才允许覆盖安装；换密钥等于换应用，
用户必须先卸载，而卸载会清空手机上的服务端数据（数据库、附件、配置）。

密钥库是团队凭证 `app-android-keystore`（凭证 id 37）：别名、口令、证书信息都在凭证说明里，仓库不写这些值。
凭证按任务授权：每个任务先 `beecodeai credential use --id 37` 物化到本任务凭证目录，不要复制到系统全局。

再用本任务凭证目录里的路径生成「安卓签名 env 文件」（0600）：

    BEECODEAI_ANDROID_KEYSTORE=<本任务凭证目录>/files/<凭证提供的密钥库文件>
    BEECODEAI_ANDROID_KEYSTORE_PASSWORD=<口令>
    BEECODEAI_ANDROID_KEY_ALIAS=<凭证里登记的别名>
    BEECODEAI_ANDROID_KEY_PASSWORD=<口令>

构建只从这个环境变量读文件路径，没有默认值：

    BEECODEAI_ANDROID_SIGNING_ENV_FILE=<本任务凭证目录>/android-signing.env

`build-android` 启动时加载文件，已显式设置的变量优先；`build-all` 启动先跑同一检查，路径没设、文件不存在或缺键都立即失败。
`prod` 代号的 APK 打 release 变体，缺任一项直接失败，不回退调试签名——调试签名的包装不进
用户已装的正式包，等于发了一个装不上的版本。其它代号的 APK 仍打 debug 变体，方便验收时
`run-as` 读文件、开 WebView 远程调试。

第五个变量 `BEECODEAI_ANDROID_VERSION_CODE` 不用手填：它由 `deploy/build-products.mjs` 按 buildId 派生后注入。直接调 `webapp/scripts/build-apk.sh` 时要自己给，缺了同样构建失败。

版本字段口径：`versionCode` 由 buildId 的时间戳派生（UTC 分钟数，单调递增，Android 靠它判断升级）；
`versionName` 就是 buildId，系统「应用信息」页显示它，与 App 关于页看到的是同一个串。

密钥库丢了就再也无法给已装用户升级（他们只能卸载），所以必须长期备份。

## 手机服务端版 APK

手机服务端版（主机版）需要一份约 229 MiB 的离线运行时资产（152 个 Termux aarch64 包、Pi 运行时归档、Meilisearch 二进制与 build-info、PP-OCRv6 模型），
所以默认不跟着 `build-all` 跑。它有两种构建方式：

    # 同批构建（推荐，发布用）：一次 buildId 同时产出 14 条元数据的制品目录与主机版 APK
    node deploy/build-all.mjs --with-app-server --assets-dir ~/.cache/beecodeai/android-runtime

    # 从已有制品目录重建 APK（不产出新制品；跨 commit 会被 Git 后缀校验拒绝）
    node deploy/build-app-server.mjs --deployment prod --artifacts build/server-artifacts/<buildId>

    # 明确不要制品：产出「不含桌面安装」的开发包
    node deploy/build-app-server.mjs --deployment prod --without-artifacts

`--with-app-server` 的执行顺序是固定的：标准 APK → 生成 13 条 metadata → 主机版 APK（把这份 metadata 打进包）→
补一条 `app-server` 成为 14 条。APK 内嵌的始终是 13 条运行期制品（它自己的 sha256 打不出来），
14 条只用于 CDN 发布。

资产放在团队中国移动云盘 `/构建依赖/beecodeai/android-runtime`，同步到本机全局缓存
`~/.cache/beecodeai/android-runtime`（`node deploy/ci/check-cloud-assets.mjs --pull`），再由 `--assets-dir` 指过去；
每个文件的大小与 sha256 固定在 `deploy/android-runtime/packages.lock.json`（一个条目一个文件），构建时逐个校验。
准备步骤、没有 cloud139 时的替代路径、升级流程见 [deploy/android-runtime/README.md](../deploy/android-runtime/README.md)。

这套资产以前是手工拼的快照：主干新增迁移不会进清单（空库首启崩在 `passwordHash`）、
adb 及其依赖从未放进去、清单可执行位靠手改。现在由 `deploy/android-runtime/build.mjs` 每次从
当次主干产物重新拼装，并在构建末尾校验迁移覆盖、可执行位与符号链接，任一不满足直接失败。

## 构建目录

    build/
      install-quick.sh                生成的在线/离线安装器
      deploy-assets/                  随包资产（README、cleanup、backup）
      daemon/                         裸 daemon + build 脚本 audit（不进包）
      desktop/windows/                Setup + desktop-feed/
      app/                            beecodeai-app-android.apk
      app-server/                     beecodeai-app-android-server.apk
      server-artifacts/<buildId>/     13 个物理制品 + metadata.json（--with-app-server 时另加主机版 APK）
      beecodeai-server-amd64.docker
      beecodeai-server-arm64.docker
    dist/
      build-info.json
      release/beecodeai-<buildId>/    离线包
      acceptance/                     runtime-test tar.gz + audit.json

### server-artifacts

`build/server-artifacts/<buildId>/` 是镜像内 `/app/server-artifacts/<buildId>/` 的直接内容，默认 14 个文件
（13 个物理制品 + metadata.json；用 `--with-app-server` 构建时再按第二阶段加 1 个主机版 APK）：

- 5 个 daemon：`beecodeai-linux-x64`、`beecodeai-linux-arm64`、`beecodeai-windows-x64.exe`、`beecodeai-macos-x64`、`beecodeai-macos-arm64`
- 4 个 desktop：`beecodeai-desktop-linux-x64`、`beecodeai-desktop-linux-arm64`、`beecodeai-desktop-macos-x64`、`beecodeai-desktop-macos-arm64`
- `beecodeai-setup-windows-x64.exe`
- `beecodeai-app-android.apk`
- `releases.windows.json`
- `beecodeai-desktop-windows-x64-<buildId>-full.nupkg`
- `metadata.json`

主机版构建额外产出（清单里 `kind=app-server`，14 条）：

- `beecodeai-app-android-server.apk` —— 只在 `--with-app-server` 或 `--artifacts` 重建时出现。
  它**不写进 APK 自身内嵌的那份 metadata**（包里始终是 13 条运行期制品，不含 APK 自己的 sha256）；
  这条 `app-server` 只追加到发布用的 14 条清单里，供 CDN/官网发布使用。

Linux/macOS 的 daemon 与 desktop 都是裸文件，不再打 tar/zip。Windows 的 nupkg 是唯一允许 buildId 进物理文件名的例外；feed 的 `FileName`、metadata 的 `files[].file`、实际文件三者同名。

`metadata.json` schemaVersion=2，只有扁平 `files[]`，每项含 `file/kind/platform/arch/format/sha256/size`，可选 `displayName/channel`。`kind` 为 daemon、desktop、setup、app、app-server、feed、update（`app-server` 是主机版 APK，与标准 APK 同平台同架构，必须有独立类型）。没有 aliases，`/dl` 纯静态。

## 离线包

    node deploy/release.mjs

产出 `dist/release/beecodeai-<buildId>/`：

    install-quick.sh             安装器（装 server + postgres + meilisearch，并装本机接入器；--only-server 只装 server）
    cleanup-server-images.sh     独立工具：清理旧 server 镜像
    backup/                      参考脚本：备份，按 backup/README.md 配置
    README.md
    SHA256SUMS
    images/amd64/  3 个 .docker
    images/arm64/  3 个 .docker

`install-quick.sh` 由 `deploy/build-install-script.mjs` 生成：先按 `INCLUDES` 把 `deploy/installer/*.sh`（json/report/install-docker/compose-stack/daemon-install）内联进主模板，再替换 BUILD_ID、镜像仓库与两个依赖镜像 tag 四个常量；内联文件只放定义，可执行流程留在主模板；`cleanup` 与 `backup` 由同一步复制到 `build/deploy-assets`（分别来自 `deploy/installer` 和 `deploy/backup`），`deploy/release.mjs` 再从那里放进离线包根目录。安装器靠同目录有没有 `images/<arch>/` 判断在线还是离线（有就 load，没有就 pull），镜像目录固定 3 个归档：server、postgres、meilisearch。server 归档必须 tag `beecodeai-server:<buildId>`，从 `build/beecodeai-server-<arch>.docker` 复制，不重新 build。

release 校验：`metadata.json` schema/数量/文件名/SHA-256/大小；feed `FileName` 必须在 files 中；server 归档必须含 `manifest.json` 引用的全部 blob。任一失败终止，不产出半包。

## 发布镜像

发布需要两套凭据：`TCR_USERNAME` / `TCR_PASSWORD` 是 registry 推送账号；`tccli` 必须已登录**命名空间所属账号**（个人版 OpenAPI 只认这个账号，多 profile 时用 `TCR_CLI_PROFILE` 指定，用错账号查私有仓库会报 `InternalError`）。

脚本在推送前会逐仓库确认：不存在就建成公有；已存在但是私有则**报错停下**，不自动改可见性（可能是别人的或内部的镜像，需要人工确权后用报错里给出的命令处理）。TCR 个人版新仓库默认私有，push 到不存在的仓库名会被隐式建成私有仓库，之后匿名客户端（一键安装器 / 组件安装器）就拉不到，所以建仓这一步放在推送之前。

    TCR_USERNAME=... TCR_PASSWORD=... node deploy/publish-images.mjs --build-id <buildId>

或者 arm64 在别处构建：

    TCR_USERNAME=... TCR_PASSWORD=... node deploy/publish-images.mjs \
      --build-id <buildId> --arm64-ref <registry>/<ns>/beecodeai-server:<buildId>-arm64

发布 2 个依赖镜像 mirror（postgres、meilisearch）+ `beecodeai-server:<buildId>` 多架构 manifest，并把 `latest` 指到同一 digest。server 镜像直接以仓库根为 build context（`Dockerfile.dockerignore` 只放行 `build/server-artifacts`、`build/server-dist` 与 `webapp/dist`），不需要把产物复制到根目录。

**前置**：镜像是装配式，`publish-images` 必须在 `build-all` 之后跑——它依赖 `build/server-artifacts`、`build/server-dist` 与 `webapp/dist` 三份宿主产物（后两者由 `build-all` 的宿主构建步骤产生）。


## 发布在线安装器

站点 `https://code.ezboti.com/install.sh` 提供的是**一键安装器**（`build/install-quick.sh` 的内容）。发布在 beecodeai-web 仓库做编排，构建留在本仓库：

1. `node deploy/build-all.mjs` → `node deploy/release.mjs` → `TCR_USERNAME=... TCR_PASSWORD=... node deploy/publish-images.mjs --build-id <buildId>`
2. 把 `build/install-quick.sh` 覆盖到 beecodeai-web 的 `public/install.sh`，**与站点文档改动同一个提交**
3. `cd beecodeai-web && ./deploy-makers`
4. 校验三条：`curl -fsSL https://code.ezboti.com/install.sh | sha256sum` 等于本地文件；文件里 `BUILD_ID=` 等于 `dist/build-info.json` 的 buildId；在一台干净 VM 上按站点那行命令装一遍
5. 回滚：`git -C beecodeai-web checkout <上一提交> -- public/install.sh`，再 `./deploy-makers`，重跑第 4 条校验

硬约束：**先推镜像、再发脚本**（否则用户拿到脚本拉不到镜像）。镜像 tag 不可变，所以回滚只需改站点指针。

## 验收

正式验收在真实 VM + Docker 上走离线包和在线安装两条路径；证据（截图、`docker inspect`、`/dl` 响应、health）随 PR 提交。Runtime 标准测试仍是 `dist/acceptance/beecodeai-runtime-test.tar.gz`，完整 CLI/manifest 见 [deploy/acceptance/README.md](../deploy/acceptance/README.md)。

关键检查：

- 离线包 `sha256sum -c SHA256SUMS` 全 OK。
- `/app/server-artifacts/<buildId>/` 14 个文件；`/dl/<buildId>/metadata.json` 200。
- `/dl/<buildId>/beecodeai-linux-x64`、`/dl/<buildId>/beecodeai-desktop-linux-x64` 200；`/dl/<buildId>/install.sh` 404。
- 重跑 `install-quick.sh`（本机只有一个部署时可省略 `--deployment`；有多个部署时必须写明）保留 `config/` 与命名数据卷，重新生成 `compose.yaml`；`--only-server` 会等 `/api/server/health` 就绪后再打印结果。

