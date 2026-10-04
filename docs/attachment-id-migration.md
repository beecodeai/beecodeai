# 附件 id 迁移（text UUID → integer identity）— 一次性运维手册

> 适用于**已上线且 attachments 非空**的部署（v6 `beecodeai_prod`、v7 `beecodeai_v7` 等）。
> 空库/全新部署由 Server 启动时的条件迁移 0059 自动完成，无需本手册。

## 背景
- `attachments.id` 由 text UUID 改为 integer identity；ref 变为 `mention://attachment/<id>.<ext>`。
- 磁盘仍是 `<yyyymmdd>/<id>.<ext>`；旧文件由脚本改名。
- 旧正文（`taskEvents.content` / `tasks.description`）会被改写，并重刷搜索索引。
- **悬空旧 ref**（uuid 在 `attachments` 无对应行）原样保留，脚本在报告里给出 `danglingOldRefs` 计数。

## 前置
1. **停旧 Server**（维护窗口，禁止写入）。
2. **备份 DB + 附件目录**（回滚唯一依赖）。
3. `docker load` 新镜像。

## 执行（v6 / v7 各跑一次）
`compose` 服务名为 `server`，compose 文件为 `$DATA_DIR/docker-compose.yaml`；环境沿用部署的 `BEECODEAI_SERVER_DATABASE_URL` 与 `BEECODEAI_SERVER_ATTACHMENT_DIR`。

```bash
# 1. 只读演练：打印 state / 计数 / 计划，不写库、不移动文件
docker compose -f "$DATA_DIR/docker-compose.yaml" run --rm --entrypoint node server dist/migrate-attachment-ids.js

# 2. 审阅后再写入：DDL-A → 改名文件 + 改写正文 + 搜索重刷 → 写映射 → DDL-B
docker compose -f "$DATA_DIR/docker-compose.yaml" run --rm --entrypoint node server dist/migrate-attachment-ids.js --apply

# 3. 起新版（条件迁移 0059 记为 no-op）
deploy.sh upgrade
```

- 默认在 CWD 写 `attachment-id-migration-map.json`；用 `--mapping <path>` 指定，该文件用于窗口内 `--revert`。
- 脚本幂等：半途中断可重跑；已是终态则 no-op。

## 校验
- `--apply` 报告里的 `danglingOldRefs` 与预期一致（这些是迁移前就点不开的旧链接）；
- `movedFiles + skippedFiles == attachments 行数`；
- 抽查：`attachment/get` 返回整数串 `id` 且带 `createdAt`；含附件的任务搜索命中新 ref。

## 回滚
窗口内（尚未起新版）：
```bash
docker compose -f "$DATA_DIR/docker-compose.yaml" run --rm --entrypoint node server dist/migrate-attachment-ids.js --revert --mapping <path>
```
窗口结束后：恢复 **DB + 附件目录备份** 并回旧版本。

## 边界
- 解析器与客户端只认新形态 `mention://attachment/<id>.<ext>`；旧 `<date>/<uuid>.<ext>` 不再解析。
- daemon 本地 Message Store、LLM 原生上下文里的旧 ref 在切换后一次性失效。
- server/daemon/APP 需同步升级。
