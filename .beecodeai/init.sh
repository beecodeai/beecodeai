#!/usr/bin/env bash
# beecodeai init.sh — agent 启动前在仓库根（cloneRoot）自动执行。
#
# 由 daemon 的 runInitScript 调用，环境变量 BEECODEAI_AGENT_ID / BEECODEAI_TASK_ID 已注入。
# 本脚本进入版本控制（跨 workdir / agent 共享），只放通用初始化逻辑；
# 本地敏感信息（路径 / 账号）走环境变量或 Repo description，绝不硬编码进这里。
set -euo pipefail

echo "[init] 安装 daemon 依赖..."
(cd daemon && npm ci)

echo "[init] 安装 webapp 依赖..."
(cd webapp && npm ci)

# 开发数据库：本地生产库路径通过 BEECODEAI_DEV_DB 环境变量注入，不写死进 git。
# 首次开发时从生产拷贝（例子）：cp ~/.beecodeai-v4/beecodeai-v4.db daemon/data/beecodeai-dev.db
# 路径跟随 BEECODEAI_ENV：v4→~/.beecodeai-v4/，v5→~/.beecodeai-v5/，prod→~/.beecodeai/
if [[ -n "${BEECODEAI_DEV_DB:-}" && -f "${BEECODEAI_DEV_DB}" ]]; then
  mkdir -p daemon/data
  cp "${BEECODEAI_DEV_DB}" daemon/data/beecodeai-dev.db
  echo "[init] 已复制开发数据库 → daemon/data/beecodeai-dev.db"
fi

echo "[init] 完成"
