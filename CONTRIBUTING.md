# 贡献指南

感谢参与艺爪编程（beecodeai）。本文说明怎么搭环境、怎么提交。

## 开发环境

需要 Node.js 24 与 Bun（版本见 `.mise.toml`）。首次检出后按 lock file 安装各组件依赖：

```bash
(cd server && bun install --frozen-lockfile)
npm --prefix webapp ci
(cd daemon && bun install --frozen-lockfile)
npm --prefix deploy/acceptance ci
```

各组件的启动、测试与构建见组件目录下的 README。

## 界面与原型

涉及 webapp / 桌面 / 手机界面的改动，先读 [docs/prototype-design.md](./docs/prototype-design.md)：原型在真实 webapp 里做 1:1 POC，独立 HTML 只能做方向草图；POC 覆盖、评审清单和证据要求见该文档。

## 本地 pre-commit 门禁

仓库的 hook 放在 `.husky/`，启用一次即可：

```bash
git config core.hooksPath .husky
```

Agent 工作区在每次 Worker 启动时由 `.beecodeai/init.sh` 自动执行上面这条设置；本地人工克隆仍需手动执行一次。

之后 `git commit` 会在本地执行：

- 分支与工作区检查（禁止直接提交 `main`，要求工作区干净）；
- 提交身份检查：作者或提交人的名称命中主流 Agent 名单时拒绝提交（`deploy/check-commit-identity.mjs --pending`；私有名字用 `IDENTITY_DENYLIST_FILE` 指定仓库外清单）；
- webapp 静态检查（本次提交含 `webapp/` 变更时）；
- OSS 就绪扫描：密钥、个人邮箱与私有词表（`deploy/oss-preflight.mjs`）。

> 本地 hook 只防手滑，不是硬门禁，可以用 `git commit --no-verify` 绕过。PR 推送后会自动跑 PR 门禁（格式 / lint / 类型 / 迁移快照 / 契约 / 开源检查 / 提交信息检查，约 1 分钟），见 [deploy/ci/README.md](./deploy/ci/README.md)。

本地全量扫描需要一个不提交进仓库的私有词表（路径由 `OSS_DENYLIST_FILE` 指定，默认 `.git/beecodeai-oss-denylist.txt`）；没有词表时仍会检查密钥与个人邮箱。PR 门禁用的是 runner 机器上的 `/etc/beecodeai-ci/oss-denylist.txt`，提交人身份由 `deploy/check-commit-identity.mjs` 单独检查。

## 提交规范

- 改动走分支 + Pull Request，不直接推 `main`；
- commit message 需包含独立一行 `ALL_TESTS_PASSED`（只改文档的提交不需要；PR 门禁同样校验）；
- 提交前跑对应组件的聚合门禁：server `bun run check`、daemon `bun run check`、webapp `npm run check`；
- 改动包含数据库迁移时，先同步 `main`，按最新 `server/drizzle/meta/_journal.json` 生成迁移；编号冲突时重编号并重生成 tip 快照，同步内核迁移计数断言；
- commit message 只写技术描述：**不写机器名、会话编号、任务编号、运行时长**这类内部现场信息。pr-gate 的「开源检查」会扫描 `origin/main..HEAD` 的提交信息（`deploy/oss-preflight.mjs --range=origin/main --messages`），命中即红；一旦合进主干，只能改写历史才能清掉。

## 开发者原创声明（DCO）

贡献者需要对提交签名，表示有权按本项目许可提交该贡献：

```bash
git commit -s
```

签名即同意 [Developer Certificate of Origin 1.1](https://developercertificate.org/)。

## Skill 贡献

Agent skill 的注册与贡献流程归后续社区工作，本仓库暂不接受 skill 提交。

## 验收检查清单

提交验收和审查验收都按这四项过，任何一项不成立就不要推进：

1. **交付物可获取**：先下载并核对哈希；拿不到就退回，不要先读材料。
2. **数字有出处**：体积用实际字节（`stat` / `du -sb`）并写明命令；用例数从测试输出抄。
3. **产物可自证**：buildId / 版本号要与干净工作区（`git status` 干净）的提交对应。
4. **测试覆盖真实分支**：给函数加可选参数并改变判定强度时，测试必须传生产实际传的那组参数。

## 安全

漏洞请按 [SECURITY.md](./SECURITY.md) 私下报告，不要公开提 issue。
