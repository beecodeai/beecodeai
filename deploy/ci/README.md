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

`.gitea/workflows/pr-gate.yml`：PR 打开 / 更新时自动触发（也可手动 `tea actions workflows dispatch pr-gate.yml --ref <分支>`），约 50 秒；覆盖四模块格式 / lint / 类型、server + daemon `db:check`、RPC 契约、deploy 单测，以及开源检查（密钥 / 个人邮箱 / 私有词表）。硬超时 3 分钟。

开源检查看的是"本 PR 引入的全部内容"：`git rev-list --objects origin/<base>..HEAD` 里的所有 blob，包括中间提交写进去、后面又删掉的版本。所以"提交了敏感信息、下一个提交删掉"也会被拦住。

**文件名也查**：路径本身可能带私有词，所以每次扫描都会单独枚举路径。历史路径用 `git log --all --raw --no-renames -m -z`——`-m` 覆盖 merge commit 的逐父差异（不加会漏扫），`-z` 避免中文/空格路径被引号转义。不能只靠 `rev-list --objects`：同一内容改名或复制后，它只保留一个路径。

**命中只输出序号**（`DENY #7`），路径命中时命中的片段打码成 `***`；失败日志里不会出现词本身。

**二进制显式跳过**：输出 `SKIP <路径> (binary, 未检查)` 并计入汇总，PASS 会写明"未检查 N 个二进制"，不把跳过说成已清零。

提交信息正文也一起查（`--messages`）：它同样会随仓库公开。消息正文只查密钥与词表；邮箱由身份检查负责——作者邮箱本来就随 git 元数据公开。

词表放在 **runner 机器上的文件** `/etc/beecodeai-ci/oss-denylist.txt`（root:ubuntu、0640，一行一个词），**不进仓库**。工作流只传路径、不经过 `env`，所以步骤日志里不会出现词表内容；**显式指定的词表读不到或为空时退出码 2**，不退化成「0 条通过」。

需要回看或变更词表时，在 runner 上 `sudo cat` / `sudoedit` 这个文件；不要把它复制回仓库、任务附件或聊天记录。

提交身份另有一条检查：`deploy/check-commit-identity.mjs`——作者或提交人的名称 / 邮箱命中 AI/Agent 清单即失败。名称整串或**切词**命中都算（`Claude Code`、`OpenAI Codex`、`GPT-Astra` 都会被拦）。它只查身份，不查正文：`claude` / `codex` / `DSH` 在产品里是运行时名字，正文出现是正常的。

## 密钥扫描（gitleaks + Kingfisher）

规则唯一来源是仓库根的 `.gitleaks.toml`（`[extend] useDefault = true` 不能删，否则内置规则会被整体替换）。白名单挂在具体规则上、只匹配具体值，不按路径开白。

- **PR 门禁**：只跑 gitleaks（离线，`--log-opts=origin/<base>..HEAD`），不接 baseline——本 PR 范围内出现任何命中都失败。
- **夜间**：gitleaks 全历史 + Kingfisher 全历史（`--no-validate --no-update-check`，完全离线），两者都可用 baseline 豁免已确认的历史命中。
- **baseline 语义差异（实测）**：gitleaks 按 `commit+file+line` 匹配，同一值换到新路径仍会报；Kingfisher 按**值**匹配，同一值换位置会被放过。因此 **Kingfisher baseline 只允许登记项目 gitleaks 规则也能识别的命中**，否则会形成两套工具都发现不了的盲区；该边界靠 gitleaks 兜底。
- **已知夜间红项**：`compose.yaml:36` 的 `BEECODEAI_SERVER_SECRET_KEY`（本地试用值，文件已从树上删除）只被 Kingfisher 识别、gitleaks 无对应规则，按准入规则**不登记 baseline**，因此夜间的 Kingfisher 步骤会红。该项由开源清理任务（44700）跟踪，处置方式待负责人决定（针对性重写历史或接受该试用值公开）；轮换口令不会消除历史字符串。
- baseline 文件：`/etc/beecodeai-ci/gitleaks-baseline.json`、`/etc/beecodeai-ci/kingfisher-baseline.yml`（root:ubuntu、0640）。两者都不含明文（gitleaks `--redact`；Kingfisher 存哈希指纹），但仍不放仓库。
- **Kingfisher 必须带 `--redact`**：实测不加时，SARIF 产物里是**明文密钥**（同一合成值出现 2 次）；加了才是哈希，日志与 SARIF 均 0 明文。SARIF 写到 runner 临时目录后立即删除，不上传制品、不进仓库。
- 安装（CI 主机，版本固定）：`gitleaks 8.30.1` 用官方 `checksums.txt` 校验；`kingfisher 2.16.0` **没有 CHECKSUM.txt**，用 GitHub API 的 `digest` 字段校验（`sha256:97cdbe77…`）。

## 依赖公告检查

`deploy/ci/check-dependencies.mjs`：`npm audit`（webapp）+ `bun audit`（server/daemon），出现 critical/high 即红。**没有白名单、没有登记表**——红项只能靠升级或替换消失。

- 只在夜间 `full-gate` 跑，不进 PR 合并路径（否则修漏洞的 PR 会被存量红挡住）。
- 退出码：`0` 通过；`1` 存在未处置的 critical/high；`2` 查询失败或输出解析失败（文案写明「不等于干净」）。
- **红项跟进**：出现红项 → 开任务承接 → 修复后重跑 → 红项消失即销号；销号由当前清理任务在最终核对时确认。红门禁有任务跟进，不等于满足开源放行条件。

`full-gate` 每晚跑全库：文件内容 + 历史路径 + 提交信息 + 提交身份 + 密钥 + 依赖公告。

## 排障

- **作业日志**：Gitea 仓库 Actions 页面的 Run 里；失败时 workflow 最后一步会把各阶段日志头尾打出来。
- **PG 连不上**：这台机器的 PostgreSQL 只监听 `127.0.0.1`（`docker port pg17test` 可见）。workflow 里会把 `PG17_DATABASE_URL` / `PG17_APP_DATABASE_URL` 的 host 换成本机回环再用。
- **`Cannot find package 'ws'`**：`deploy/acceptance` 有自己的 `package.json`（声明了 `ws`），装依赖时要在那里跑 `npm ci`。不要用软链接、也不要在仓库根加 `node_modules` / `package.json` 来绕过——那是把局部问题变成全局约定。
- **改限额**：CPU/内存/nice 都在 `beecodeai-ci-runner.service` 里，改完 `daemon-reload` + `restart`。