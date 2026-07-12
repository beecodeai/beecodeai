# Runtime Acceptance Tests

独立、隔离的验收测试环境，用于测试 8 个 Runtime 的 selfTest。

## 快速开始

### 1. 配置 API 密钥

```bash
cp tests/acceptance/.env.acceptance.example tests/acceptance/.env.acceptance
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

## 目录结构

```
tests/acceptance/
├── seed.ts                    # 生成 seed DB
├── run-acceptance.mjs         # 主入口脚本
├── .env.acceptance.example    # provider 密钥模板
├── .env.acceptance            # 实际密钥（gitignore）
└── README.md
```

## Seed DB 内容

- **Providers**: 4 个（deepseek anthropic/openai、mimo anthropic/openai）
- **Agents**: 8 个（每种 runtime 一个）
- **Repo**: 1 个 test 类型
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
