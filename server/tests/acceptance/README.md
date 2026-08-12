# Runtime Acceptance Tests

独立、隔离的验收测试环境，用于测试 Runtime selfTest 和 webapp E2E。

## 快速开始

### 1. 配置 API 密钥

```bash
cp .env.acceptance.example .env.acceptance
# 编辑 .env.acceptance，填入真实的 API 密钥
```

### 2. 运行后端自动化测试

```bash
# 测试所有 runtime
npm run acceptance:test

# 测试单个 runtime
npm run acceptance:test -- --runtime=goose
npm run acceptance:test -- --runtime=codex
npm run acceptance:test -- --runtime=codebuddy
```

可选 runtime：`codebuddy`, `codex`, `claude`, `opencode`, `goose`, `kimicode`, `mimocode`, `qwencode`

输出 JSON 报告到 `tmp/acceptance/<run-id>/result.json`。

### 3. 启动手工验收环境

```bash
npm run acceptance:server
```

启动 daemon + webapp，输出 TailScale 可访问的一键 URL。

### 4. 运行 webapp E2E

```bash
cd ../webapp
npm run test:e2e
```

该命令始终创建隔离 daemon、迁移并写入 acceptance seed，再启动 webapp 和
Playwright。浏览器通过真实 HTTP 与 WebSocket 连接随机端口上的 daemon；测试完成后
默认清理该次运行的 daemon、webapp、数据库和日志。传入 `-- --keep-artifacts` 可保留
本次 daemon 日志与数据库用于排障；Playwright 失败截图/trace 按其默认 `test-results/`
规则保留。

UI E2E 不调用 LLM，因此不需要 API Key。`npm run acceptance:test` 仍会调用各 runtime，
需要 `.env.acceptance` 中的真实 API Key。

## PR/MR 查看与合并验收

PR/MR 状态不缓存；每次打开或手动刷新都由 daemon 直接查询平台。执行合并后，
daemon 会立即再查一次，只有 post-view 明确返回 `merged` 才视为成功。

### 工具与认证

daemon 必须在自己的运行用户下找到真实二进制文件，不能使用 shell wrapper 代替验收。

| 平台 | 必需工具 | 认证与自检 |
|---|---|---|
| GitHub | `gh` | `gh auth status --hostname github.com` |
| GitLab | `glab` | `GITLAB_HOST=<host> glab auth status --hostname <host>` |
| Gitee | `mcporter` + 名为 `gitee` 的 MCP | `mcporter auth gitee`，然后 `mcporter list gitee --schema` |

记录 daemon 实际使用的绝对路径：

```bash
type -a gh
type -a glab
type -a mcporter
```

### 安全测试对象

- 三个平台分别准备独立私有测试仓库与可丢弃 PR/MR，不对生产仓库做失败/冲突测试。
- 成功对象：head 可直接合并；失败对象用分支保护或冲突制造，不修改真实业务数据。
- 每次点击合并前记录 Task stage；成功后确认只新增一条 system 成功评论且 stage 不变。
- 失败或 post-view 无法确认时不应新增 system 成功评论；UI 必须显示 CLI 事实和平台事实。

### 手机检查清单

1. 用 `npm run acceptance:server` 启动隔离环境，在 360px 和 390px 宽度分别截图。
2. 长 repository path 只截断 repo，平台和 PR/MR 编号始终可见，整个组件可点且有完整无障碍名称。
3. merged/closed 详情不出现 behind、mergeability、冲突或操作；open 详情按身份、决策、风险、操作排列。
4. 手动刷新期间不清空旧内容且不能重复提交；失败后明确标记 stale。
5. 合并按钮不再弹出二次确认；请求期间禁用，返回后以 post-view snapshot 更新页面。

## 目录结构

```
tests/acceptance/
├── seed.ts                    # 生成 seed DB
├── run-acceptance.mjs         # 主入口脚本
└── README.md

daemon/
├── .env.acceptance            # 实际密钥（gitignore）
└── .env.acceptance.example    # API 密钥模板
```

## Seed DB 内容

- **Providers**: 3 个（acc-anthropic、acc-openai、acc-response）
- **Agents**: 9 个（每种 runtime 一个）
- **Repos**: 1 个 runtime test 类型 + 1 个 UI 可见的 git 类型
- **Task**: 1 个非 LLM 的开放任务（仅供 UI 断言，不创建 session）
- **Stages**: 默认 5 个

## 环境隔离

| 项目 | 方案 |
|------|------|
| 端口 | OS 分配空闲端口，PORT=BEECODEAI_PORT |
| DB | 每 run 独立，`data/acceptance/<run-id>/beecodeai.db` |
| Proxy | NO_PROXY=127.0.0.1,localhost |
| 进程 | 测试后 kill 整个进程组 |

## Webapp URL 参数

启动 webapp 后，访问 `http://<host>:<port>/?daemon=<host>:<port>` 可自动连接 daemon。

优先级：`URL ?daemon=` > localStorage > 默认 localhost:9628
