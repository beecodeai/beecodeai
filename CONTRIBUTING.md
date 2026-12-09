# 贡献指南

感谢参与艺爪编程（beecodeai）。本文说明怎么搭环境、提交改动，以及公开仓的 PR 怎么合并。

## 仓库与公开仓

项目在 Gitea 主库开发；公开仓是主库的镜像，`main` 和 tag 由维护者从主库快进同步。欢迎在公开仓提 Issue、参与 Discussions、提交 PR；不要在公开仓直接合并 PR，也不要向公开仓 `main` 推送。

## 开发环境

需要 Node.js 26 与 Bun（版本见 `.mise.toml`）。首次检出后按 lock file 安装各组件依赖：

```bash
(cd server && bun install --frozen-lockfile)
npm --prefix webapp ci
(cd daemon && bun install --frozen-lockfile)
npm --prefix deploy/acceptance ci
```

各组件的启动、测试与构建见组件目录下的 README；PostgreSQL、测试与送审约定见 [docs/development.md](./docs/development.md)。

## 界面与原型

涉及 webapp / 桌面 / 手机界面的改动，按 `beecodeai-design` 技能的原型规范：原型在真实前端里做 1:1 POC，独立 HTML 只能做方向草图；覆盖、评审清单和证据要求见该技能。

## 本地 pre-commit 门禁

仓库的 hook 放在 `.husky/`，本地克隆启用一次即可：

```bash
git config core.hooksPath .husky
```

之后 `git commit` 会在本地执行：

- 分支与工作区检查（禁止直接提交 `main`，要求工作区干净）；
- 提交身份检查：作者或提交人的名称命中主流 Agent 名单时拒绝提交；
- webapp 静态检查（本次提交含 `webapp/` 变更时）；
- OSS 就绪扫描：密钥、个人邮箱与私有词表（`deploy/oss-preflight.mjs`）。

> 本地 hook 只防手滑，不是硬门禁，可以用 `git commit --no-verify` 绕过。Gitea 主库的 PR 打开或更新时会自动跑 PR 门禁（格式 / lint / 类型 / 迁移快照 / 死代码 / 行数 / 开源检查 / 提交信息检查，目标 60 秒内完成）；公开仓的 PR 由维护者搬进主库后跑同一套门禁。

本地全量扫描需要一个不提交进仓库的私有词表（路径由 `OSS_DENYLIST_FILE` 指定，默认 `.git/beecodeai-oss-denylist.txt`）；没有词表时仍会检查密钥与个人邮箱。

## 提交规范

- 改动走分支 + Pull Request，不直接推 `main`；
- commit message 需包含独立一行 `ALL_TESTS_PASSED`（只改文档的提交不需要；PR 门禁同样校验）；
- 提交前跑对应组件的聚合门禁：server `bun run check`、daemon `bun run check`、webapp `npm run check`；
- 改动包含数据库迁移时，先同步 `main`，按最新 `server/drizzle/meta/_journal.json` 生成迁移；编号冲突时重编号并重生成 tip 快照；
- commit message 只写技术描述：**不写机器名、会话编号、任务编号、运行时长**这类内部现场信息。PR 门禁会扫描本次 PR 的提交信息（`deploy/oss-preflight.mjs --messages`），命中即红；一旦合进主干，清理成本很高。

## 开发者原创声明（DCO）

贡献者需要对提交签名，表示有权按本项目许可提交该贡献：

```bash
git commit -s
```

签名即同意 [Developer Certificate of Origin 1.1](https://developercertificate.org/)。维护者合并前会核对每个提交的 `Signed-off-by`；没有签名的提交会被要求补上。

## 公开仓 PR 的合并流程

公开仓的 PR 不会被直接合并。维护者会把它搬进 Gitea 主库，过 PR 门禁后用合并提交（merge commit）合进 `main`，再同步回公开仓；同步后 GitHub 上的 PR 会显示为已合并。

1. 基于最新 `main` 开分支，提交用 `git commit -s` 签名，并按「提交规范」在提交信息里加独立一行 `ALL_TESTS_PASSED`（只改文档的提交除外）。这是 PR 门禁的硬性要求；缺少时维护者会请你补充。
2. 维护者把分支拉进主库，在 Gitea 开 PR 跑门禁。
3. 门禁通过后用合并提交合进 `main`，同步回公开仓。
4. 有冲突或需要补测试时，维护者会在 PR 里说明；请按意见更新分支，不要重开一个 PR。

维护者保留贡献者的提交记录，用合并提交合进 `main`，不做 squash / rebase 重写；这样 PR 的提交是 `main` 的祖先，GitHub 才能把 PR 识别为已合并。

## 安全

漏洞请按 [SECURITY.md](./SECURITY.md) 私下报告，不要公开提 issue。

## Skill 贡献

Agent skill 的注册与贡献流程归后续社区工作，本仓库暂不接受 skill 提交。
