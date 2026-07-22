#!/usr/bin/env bash
# beecodeai init.sh — agent 启动前在仓库根（cloneRoot）自动执行。
#
# 由 daemon 的 runInitScript 调用，环境变量 BEECODEAI_AGENT_ID / BEECODEAI_TASK_ID 已注入。
# 本脚本只保留每个 workdir 独有的动态初始化；可复用输出由 .beecodeai/workdir-cache.json 声明。
set -euo pipefail

# npm ci 的 postinstall 会创建这些 hook；依赖已迁入 Workdir Cache 后仍需在每个 clone 中恢复。
if [[ -d .git && -d .husky ]]; then
  mkdir -p .git/hooks
  ln -sf ../../.husky/pre-commit .git/hooks/pre-commit
  ln -sf ../../.husky/commit-msg .git/hooks/commit-msg
  echo "[init] 已配置 Git hooks"
fi

# 开发数据库：本地生产库路径通过 BEECODEAI_DEV_DB 环境变量注入，不写死进 git。
# 首次开发时从生产拷贝（例子）：cp ~/.beecodeai-v5/beecodeai-v5.db daemon/data/beecodeai-dev.db
# 路径跟随 BEECODEAI_ENV：v4→~/.beecodeai-v4/，v5→~/.beecodeai-v5/，prod→~/.beecodeai/
if [[ -n "${BEECODEAI_DEV_DB:-}" && -f "${BEECODEAI_DEV_DB}" ]]; then
  mkdir -p daemon/data
  cp "${BEECODEAI_DEV_DB}" daemon/data/beecodeai-dev.db
  echo "[init] 已复制开发数据库 → daemon/data/beecodeai-dev.db"
fi

echo "[init] 完成"
