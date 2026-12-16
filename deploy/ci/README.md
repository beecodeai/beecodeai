# CI runner

一个 gitea/runner 进程，直接跑在 CI 主机上（host 模式），服务两类门禁：PR 门禁（`.gitea/workflows/pr-gate.yml`）与夜间全量门禁（`.gitea/workflows/ci-host.yml`）。不在容器里跑，作业用的就是这台机器上的 node / bun / git / PostgreSQL。

## 装

用官方发布页的二进制（`gitea-runner-<版本>-linux-amd64`，下载后核对 `checksums.txt`）：

```bash
sudo install -m 0755 gitea-runner /usr/local/bin/gitea-runner
sudo mkdir -p /etc/beecodeai-ci-runner /var/lib/beecodeai-ci-runner
sudo install -m 0644 deploy/ci/config.example.yaml /etc/beecodeai-ci-runner/config.yaml
sudo install -m 0644 deploy/ci/beecodeai-ci-runner.service /etc/systemd/system/
sudo chown -R ubuntu:ubuntu /var/lib/beecodeai-ci-runner
```

## 注册

注册令牌由仓库管理员在 Gitea 的仓库 Settings → Actions → Runners 里生成（一次性）。令牌写进一个临时文件再传，避免出现在命令行参数里：

```bash
umask 077 && printf '%s' '<token>' > /tmp/runner-token
sudo -u ubuntu gitea-runner register --no-interactive \
  --instance http://beecodeai.tailnet-name.ts.net:13300 \
  --token-file /tmp/runner-token \
  --name ci-host \
  --config /etc/beecodeai-ci-runner/config.yaml
rm -f /tmp/runner-token
sudo systemctl daemon-reload && sudo systemctl enable --now beecodeai-ci-runner
```

注册结果写在 `runner.file`（默认 `/var/lib/beecodeai-ci-runner/.runner`）。删掉它再注册就换了身份，不会产生第二条记录。

## PR 门禁

`.gitea/workflows/pr-gate.yml`：PR 打开 / 更新时自动触发（也可手动 `tea actions workflows dispatch pr-gate.yml --ref <分支>`），目标 60 秒内完成（硬超时 3 分钟）；覆盖 daemon / server / webapp 三个产品模块的格式 / lint / 类型、server + daemon `db:check`、死代码门禁（knip，约 2–3 秒）、行数门禁、开源检查（密钥 / 个人邮箱 / 私有词表），以及提交信息里的测试标记。deploy 单测与 RPC 契约检查不在 PR 门禁，只在夜间全量门禁跑。

开源检查看的是"本 PR 引入的全部内容"：`git rev-list --objects origin/<base>..HEAD` 里的所有 blob，包括中间提交写进去、后面又删掉的版本。所以"提交了敏感信息、下一个提交删掉"也会被拦住。

**文件名也查**：路径本身可能带私有词，所以每次扫描都会单独枚举路径。历史路径用 `git log --all --raw --no-renames -m -z`——`-m` 覆盖 merge commit 的逐父差异（不加会漏扫），`-z` 避免中文/空格路径被引号转义。不能只靠 `rev-list --objects`：同一内容改名或复制后，它只保留一个路径。

**命中只输出序号**（`DENY #7`），路径命中时命中的片段打码成 `***`；失败日志里不会出现词本身。

**二进制显式跳过**：输出 `SKIP <路径> (binary, 未检查)` 并计入汇总，PASS 会写明"未检查 N 个二进制"，不把跳过说成已清零。

提交信息正文也一起查（`--messages`）：它同样会随仓库公开。消息正文只查密钥与词表；邮箱由身份检查负责——作者邮箱本来就随 git 元数据公开。

词表放在 **runner 机器上的文件** `/etc/beecodeai-ci/oss-denylist.txt`（root:ubuntu、0640，一行一个词），**不进仓库**。工作流只传路径、不经过 `env`，所以步骤日志里不会出现词表内容；**显式指定的词表读不到或为空时退出码 2**，不退化成「0 条通过」。

需要回看或变更词表时，在 runner 上 `sudo cat` / `sudoedit` 这个文件；不要把它复制回仓库、任务附件或聊天记录。

提交身份另有一条检查：`deploy/check-commit-identity.mjs`——作者或提交人的名称 / 邮箱命中 AI/Agent 清单即失败。名称整串或**切词**命中都算（`Claude Code`、`OpenAI Codex` 都会被拦）。它只查身份，不查正文：`claude` / `codex` 在产品里是运行时名字，正文出现是正常的。

**提交信息标记**：`deploy/check-commit-marker.mjs` 在 PR 门禁里校验 `origin/<base>..HEAD` 的每个提交都带独立一行 `ALL_TESTS_PASSED`（Merge / fixup / squash / Revert 与只改文档的提交豁免）——本地 commit-msg 钩子能被 `--no-verify` 跳过，这道是硬门禁。

**私有身份项不进仓库**：通过 `--denylist=<path>` 指定仓库外清单（工作流使用 runner 上的 `/etc/beecodeai-ci/identity-denylist.txt`；格式是一行一个名字，空行与 `#` 开头忽略）。命中方式与内置规则一致：整串或切词命中都算。**显式指定了清单却读不到或为空时退出码 2**——配置错误不能当成"检查通过"；不传该参数时只跑内置的主流 Agent 名称规则；本地可用环境变量 `IDENTITY_DENYLIST_FILE` 指定清单，文件不存在或为空时跳过（开源贡献者没有这份清单）。

**合并门禁**：`main` 分支保护要求 `pr-gate / pr-gate (pull_request)` 成功；`block_admin_merge_override` 已开启，admin / 程序令牌也不能绕过。直推保留（`enable_push=true`），这道门禁只拦 PR 合并。改工作流/作业名时要同步更新 required context，否则所有 PR 会被卡住。

## 密钥扫描（gitleaks + Kingfisher）

规则唯一来源是仓库根的 `.gitleaks.toml`（`[extend] useDefault = true` 不能删，否则内置规则会被整体替换）。白名单挂在具体规则上、只匹配具体值，不按路径开白。

- **没有 baseline**。假值靠约定识别：测试用的假密钥必须一眼是假。
  - 普通假值：值里带 `TEST_ONLY_FAKE`（大小写不敏感、下划线可省、位置任意）
  - 需要保持厂商格式的解析测试：`0123456789abcdef0123456789abcdef.TESTONLYFAKE0000`
  - gitleaks 的判定对象是**提取出的那个值**：URI 规则用 `secretGroup = 1` 只取「口令」这一段，所以用户名里写标记也遮不住真实口令；同一行里的另一条真值仍会报红
  - **Kingfisher 的 `--skip-regex` 匹配的是「命中值」**，用两条并用：`(?i)test_?only_?fake`（非 URI 假值，标记在任意位置——这样 32 位十六进制开头、点后再接标记的厂商格式样本也能放行）+ `(?i)://[^\s:@/]+:[^\s@/]*test_?only_?fake[^\s@/]*@`（URI 假值，锚定口令位）。注意：URI 命中值包含用户名，若把标记写在**用户名位**，Kingfisher 会放过该 URI，这种情形由 gitleaks 的 `secretGroup` 兜住（实测它只取口令段）。同一行的其它 URI 不受影响。
- **PR 门禁**：只跑 gitleaks（离线，`--log-opts=origin/<base>..HEAD`）。
- **夜间**：gitleaks 与 Kingfisher **拆成两个独立步骤**（各自 `if: always()`），任一报红不影响另一个执行。Kingfisher 的两条跳过规则见上一条。
- **扫描范围是全部 ref**：夜间 checkout 用 `fetch-depth: 0`，refspec 是 `+refs/heads/*:refs/remotes/origin/*`，所以扫的是 main + 所有分支头，不只是 main。任何存活分支上的命中都会让夜间红——修历史时只改 main 不够，还要处理带着该值的分支。
- **全历史零命中**：gitleaks 与 Kingfisher 全历史扫描均为 0 命中（2026-11-23 实测），没有 baseline。
- **Kingfisher 必须带 `--redact`**：实测不加时，SARIF 产物里是**明文密钥**（同一合成值出现 2 次）；加了才是哈希，日志与 SARIF 均 0 明文。SARIF 写到 runner 临时目录后立即删除，不上传制品、不进仓库。
- 安装（CI 主机，版本固定）：`gitleaks 8.30.1` 用官方 `checksums.txt` 校验；`kingfisher 2.16.0` **没有 CHECKSUM.txt**，用 GitHub API 的 `digest` 字段校验（`sha256:97cdbe77…`）。

## 依赖公告检查

`deploy/ci/check-dependencies.mjs`：`npm audit`（webapp）+ `bun audit`（server/daemon），出现 critical/high 即红。**没有白名单、没有登记表**——红项只能靠升级或替换消失。

- 只在夜间 `full-gate` 跑，不进 PR 合并路径（否则修漏洞的 PR 会被存量红挡住）。
- 退出码：`0` 通过；`1` 存在未处置的 critical/high；`2` 查询失败或输出解析失败（文案写明「不等于干净」）。
- **红项跟进**：出现红项 → 开任务承接 → 修复后重跑 → 红项消失即销号；销号由当前清理任务在最终核对时确认。红门禁有任务跟进，不等于满足开源放行条件。

`full-gate` 每晚跑全库：文件内容 + 历史路径 + 提交信息 + 提交身份 + 密钥 + 依赖公告。

## 夜间全量打包

`ci-host.yml` 除 `full-gate` 外还有一个 `package-build` 作业：每天夜间用 qa 代号跑
`node deploy/build-all.mjs --deployment qa --with-app-server --assets-dir ~/.cache/beecodeai/android-runtime`，
覆盖全部 daemon/desktop 制品、Windows Setup、双架构 Server 镜像、运行时测试包，以及标准版和主机版 APK。
APK 构建入口会跑 NewApi 门禁。qa 是 debug 包、不引入签名密钥，产物不发布；如果要产 prod 签名包，
需要先把 Android 签名密钥放到 runner（另行决定）。本机缓存命中时约 5 分钟，作业超时 60 分钟。

## 夜间 Runtime / 模型矩阵的前置

夜间 `full-gate` 的矩阵跑 9 个 Runtime 的真实二进制，**不使用 workflow 的原始 PATH**：矩阵先调
`bun daemon/scripts/print-runtime-path.ts` 取产品解析引擎用的那份登录环境 PATH（`getLoginEnvironment`：
`bash -lic` 捕获交互登录环境，再由 `mergeProductPath` 把 `~/.local/bin` 前置），preflight、验证器子进程与
`--doctor` 都用这一份。所以厂商安装器把二进制放进自己的目录（`~/.kimi-code/bin`、`~/.mimocode/bin`、
`~/.opencode/bin`…）也能被看到，不需要往 `~/.local/bin` 做链接，也不用为每个新引擎改 CI。

安装步骤按 `deploy/provision/lib/engine-install.generated.sh`（由
`daemon/src/runtime/engine-install-catalog.js` 生成，`--check` 有测试守着）装缺的引擎；「缺不缺」同样用那份
登录 PATH 判断——workflow 是非交互 shell，直接 `command -v` 会把已装的厂商目录引擎误判成缺失。

装完/升级后登录环境会重新采集（`createLoginEnvironmentFingerprint` 把 `.bashrc` 的 mtime 算进指纹）。
现场核对：`node deploy/ci/run-runtime-verifiers.mjs --doctor` 打印登录 PATH 与每个引擎命中的绝对路径。

## 环境依赖验证器的前置

`verify-task-storage-ext4` 要一块真实的 ext4：夜间跑时在 `/tmp` 建 512 MiB 的 loopback 镜像、
`mkfs.ext4 -m 0` 后挂到临时目录，容量场景只把这块镜像填到 block 阈值以下。所以 runner 账户
需要免密 `sudo`（mount/umount）和 `e2fsprogs`。不要改回在共享的 `/` 上填盘：183 GiB 的根盘
填到 95% 要占掉几十 GB，既会挤到同机其它任务，也会被并发释放的空间搅成假红。

## 排障

- **作业日志**：Gitea 仓库 Actions 页面的 Run 里；失败时 workflow 最后一步会把各阶段日志头尾打出来。**Agent 没有浏览器**，用主机 `~/.netrc` 的凭据直接取：`curl -sn "http://<server>/api/v1/repos/<owner>/<repo>/actions/jobs/<jobId>/logs"`（`-n` 读 netrc；不要手拼 `-u`，凭据拼错就只剩 401，会被误判成"没有权限"）。
- **PG 连不上**：这台机器的 PostgreSQL 只监听 `127.0.0.1`（`docker port pg18dev` 可见）。workflow 里会把 `PG_DATABASE_URL` / `PG_APP_DATABASE_URL` 的 host 换成本机回环再用。
- **`Cannot find package 'ws'`**：`deploy/acceptance` 有自己的 `package.json`（声明了 `ws`），装依赖时要在那里跑 `npm ci`。不要用软链接、也不要在仓库根加 `node_modules` / `package.json` 来绕过——那是把局部问题变成全局约定。
- **改限额**：CPU/内存/nice 都在 `beecodeai-ci-runner.service` 里，改完 `daemon-reload` + `restart`。
## 质量门禁（死代码 / 克隆 / 结构重复 / 行数 / Shell）

挂在 `ci-host.yml` 的 `full-gate` 之后，每天 03:00（北京时间）随夜间任务执行，各个步骤互相独立（`if: always()`）。其中死代码门禁和行数门禁在 PR 门禁里也跑同一条命令（各自约 1–3 秒），重复代码、冗余测试与 shell 检查只在夜间报告。

| 步骤 | 命令 | 失败条件 |
| --- | --- | --- |
| 死代码门禁（knip） | `node deploy/quality/run-quality-gate.mjs --repo . --report-only-death --baseline deploy/quality/baseline.json` | 出现基线外的新死文件/新值导出（退出 1）；扫描/配置/解析/结构错误（退出 2） |
| 重复代码报告（jscpd） | `node deploy/quality/run-quality-gate.mjs --repo . --report-only-duplication` | 工具运行或报告解析失败（退出 2）；有克隆不算失败 |
| 冗余测试候选报告 | `node deploy/quality/run-quality-gate.mjs --repo . --report-only-tests` | 扫描目录缺失、测试文件语法错误、读取失败（退出 2）；有候选不算失败 |
| 行数门禁（PR） | `node deploy/quality/run-quality-gate.mjs --repo . --report-only-length --base-ref "origin/${BASE_REF}"` | 本次改动让产品代码文件越过 500 行、或让已超限文件单次净增超过 100 行（退出 1）；git 基准不可用等（退出 2） |
| 行数清点（夜间） | `node deploy/quality/run-quality-gate.mjs --repo . --report-only-length` | 只列存量超限文件，不阻断（退出 0） |
| Shell 静态检查（shellcheck） | `node deploy/quality/run-quality-gate.mjs --repo . --report-only-shell` | 渲染后的安装器或独立脚本有 warning（退出 1）；shellcheck 缺失、渲染失败、扫描失败（退出 2，不静默当通过） |

- 工具固定版本：`knip@6.44.2`、`jscpd@5.4.2`，装在 `webapp` devDependencies，随 `npm ci` 落地；脚本统一从 `webapp/node_modules/.bin` 调用，不走 npx。shellcheck 用 runner 的系统包（0.9.0）。
- **安装器为什么必须渲染后再查**：`deploy/installer/*.sh` 是构建时内联进 `install-quick.sh` 的分片，不是可执行脚本；单独查会把「在别的分片/主模板里使用」的变量误报成未使用（实测 39 条里 31 条是这种假阳性）。门禁只查两处：用 `deploy/build-install-script.mjs` 渲染出的完整安装脚本，和其余独立脚本。
- 机器结果：`tmp/quality/{death,duplication,redundant-tests,length,shell}.json`（runner 本地，全量，不截断）；面向人的日志默认最多 10 组并给出 `omitted` 数（行数清点同样按 `--limit` 截断，默认 10 个），失败时现有"失败时输出各阶段日志"步骤会打印日志尾部。
- 手工执行：在仓库根运行上表命令即可（`--repo .` 内部会 resolve 成绝对路径）；加 `--limit N` 可调人读日志条数。

构建依赖一致性检查同样只在夜间跑：`node deploy/ci/check-cloud-assets.mjs`——按 `deploy/android-runtime/packages.lock.json` 的清单逐目录列团队云盘（带服务端 sha256），只报「清单要求、云盘缺 / 大小不符 / 哈希不符」，不下载（约 10 秒）。云盘可以比清单多（旧版本、旧标签、回滚素材），多出来的不报、不处置。deploy 单测与 RPC 契约检查也在夜间（`deploy/test-metrics.mjs` 的 deploy 阶段）。

报不一致时按 `deploy/android-runtime/README.md` 的「云盘资产的提交时机」补传：云盘是 PR 合并之后的步骤，开发和 PR 门禁都不访问它；绝大多数不一致是合并后漏了同步，补传即可，不做自动同步。新机器准备本地资产用同一个脚本的 `--pull`：目录从清单推出，不再手写目录列表。

### 行数门禁的口径

只判**产品代码**、只判**本次改动**：`ts/tsx/mjs/js/java/rs/py`，排除测试（`tests/`、`*.test.*`、`*.spec.*`、`test_*.py`）与生成物（`*.d.ts`、`dist/`、`build/`、`generated/`、`gen/`、`vendor/`、`third_party/`）。豁免只有这两类，按文件性质表达，**不维护单文件白名单**。

- 三条判定：新文件超过 500 行（`NEW`）；原 ≤500 行的文件跨过 500 行（`CROSS`）；已超 500 行的文件单次净增超过 100 行（`GROW`）。
- 行数 = 换行符个数（等价 `wc -l`，末尾没换行也算一行）；比较的是本次改动的起点（`--base-ref` 与 HEAD 的共同祖先）到本提交，不看工作区未提交改动。`--base-ref` 指向的分支已经前移时，仍按这个起点比较，不会把别人在同一文件上的改动算到本次改动头上。
- 重命名/移动按 `R` 状态比较旧路径与新路径的行数，整文件搬家不算新文件；纯删除、缩短永远通过。
- 失败时的动作：把新增代码放进新文件，或先拆分超限文件。存量超限文件不要求一次拆完，只受"单次最多 +100"约束；当前清单见夜间清点生成的 `tmp/quality/length.json`，不在这里写死数量。
- 这两个数是按 180 天 1664 个真实合并 PR 回放定的（500/+100 拦下 11.5% 的 PR，同时挡住往超限文件里新增代码的 45%）。改 `MAX_LINES` / `GROW_BUDGET` 等于改门禁严格度，先重跑回放看摩擦再改。

### 基线维护

- 基线文件 `deploy/quality/baseline.json`，键为 `模块 → files / exports`，exports 用 `<file>#<name>`。
- 门禁只对**基线之外**的命中报失败；基线内的条目表示"暂不阻断"，不代表已确认无害。
- 新增条目：在清理/接受决议后运行 `node deploy/quality/run-quality-gate.mjs --repo . --report-only-death --write-baseline deploy/quality/baseline.json`，随 PR 提交并说明理由。任一模块扫描失败时脚本拒绝写基线。
- 删除条目：代码删除后同步删基线条目；若基线里有、现状没有，门禁输出 `STALE-BASELINE` 并退出 1，提示在 PR 中删除。
- **新增独立 bundle 入口**（`Bun.build` 的 `entrypoints`、`vite` 的 `input` 等）必须同时登记对应模块 `knip.production.json` 的 `entry`：knip 的生产视图看不到它，会当成新死文件（`NEW-DEAD-FILE`），门禁红。门禁输出里也带了同一条 HINT。
