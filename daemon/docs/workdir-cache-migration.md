# Workdir Cache 生产迁移说明（未执行）

配置契约与字段语义见 [Workdir Cache 配置契约](./workdir-cache.md)。

Workdir Cache 默认启用，不会自动迁移生产 `~/.beecodeai*` 的既有 Git cache；可通过 `BEECODEAI_WORKDIR_CACHE_ENABLED=0` 显式关闭。正式上线到 v4/v5/prod 前，按下面流程单独执行。

## 目标结构

```text
{beecodeaiDir}/.cache/
  repos/<repo-id>/
    source/
    workdir-cache/<entry-id>/
      manifest.json
      outputs/
```

## 上线前检查

1. 确认服务窗口：停止对应 systemd 服务，避免 daemon 正在 clone/fetch。
2. 备份 `{beecodeaiDir}/.cache` 或至少记录目录清单与磁盘剩余空间。
3. 预留首次冷构建空间：本仓库当前需要同时容纳 Git source、daemon `node_modules`、webapp `node_modules` 以及构建 staging。
4. 确认仓库已包含 `.beecodeai/workdir-cache.json`，且 Repo 配置仍显式启用 `allow_init_script`。

## 迁移策略

首版推荐保守迁移：不移动旧 cache，由新版本首次 clone 时重建新结构。

1. 停止服务。
2. 升级代码并安装服务。
3. 启动服务。
4. 触发一个开发/测试 task，观察日志中 source cache 与 Workdir Cache 首次构建是否成功。
5. 确认新 workdir 内依赖、`.git/hooks`、开发 DB 初始化均正常。
6. 稳定后再人工清理旧 `{beecodeaiDir}/.cache/<repo-id>` 目录。

如果要复用旧 Git source，可在停服务期间把旧 `{beecodeaiDir}/.cache/<repo-id>` 移动为 `{beecodeaiDir}/.cache/repos/<repo-id>/source`。移动前必须确认目标目录不存在；不要移动或复制任何 `node_modules` 到 `source/`。

## 回滚

1. 停止服务。
2. 回退代码版本。
3. 删除新结构 `{beecodeaiDir}/.cache/repos/<repo-id>/workdir-cache`（可选，释放空间）。
4. 启动旧版本服务；旧版本会继续使用旧 Git cache 逻辑或重新 clone。

## 禁止事项

- 不在服务运行时移动 `.cache`。
- 不把 `.building`、`.previous` 或半成品目录当成可用 cache。
- 不把旧 `node_modules` 手工塞进 Git `source/`，否则会被 `git clean -fdx` 删除或污染基准。
