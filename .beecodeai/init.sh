#!/usr/bin/env sh
# Worker 启动时启用仓库自带的提交门禁（.husky/pre-commit、.husky/commit-msg）。
# Daemon 每次 Worker 启动都会执行本脚本（Linux/macOS），必须幂等、快速。
# 本地人工克隆仍按 CONTRIBUTING.md 手动执行 git config core.hooksPath .husky。
git config core.hooksPath .husky
