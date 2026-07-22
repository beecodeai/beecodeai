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
