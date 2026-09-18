# Server 部署手册

Server 作为独立制品部署。构建使用现有 `node deploy/build-server.mjs --deployment <代号>` 或 `node deploy/build-all.mjs --deployment <代号>`，得到带自身 Build ID 的 Docker 镜像归档；不要求与 Daemon/Webapp 共用 Build ID。

部署主机准备受保护的 Server env 文件（数据库、搜索服务和公开/内部 URL），通过现有 `deploy/server-container.sh` 启动或替换容器。脚本会校验镜像、固定端口/网络/持久附件卷并等待容器 health；失败时保留容器日志并报告原因，不清空数据库或附件卷。

部署成功后手工执行 `deploy/cleanup-server-images.sh`，默认保留最近三个 `beecodeai-server:<Build ID>` 镜像；可用 `KEEP_IMAGES` 调整数量。该脚本不执行无界 Docker prune。

回滚时重新运行 `server-container.sh` 指向上一已验证镜像。数据库迁移不自动降级，回滚前确认旧 Server 可读取当前 schema。

## 操作检查

确认容器 health、Server health、公开 URL 和从 Server 到 Daemon endpoint 的网络可达性。Server、Daemon、Webapp 可分别构建、上传和上线；Server 更新不要求先停止旧 Daemon。
