# Webapp / APP 部署手册

Webapp 和 Android APP 作为独立制品发布，不要求 Server 或 Daemon 同时更新。构建使用现有 `node deploy/build-app.mjs` 或全量构建入口，产出 Web 静态资源以及 `prod.apk`、`dev.apk`。

APK 按 Build ID 生成版本化文件名，上传到部署环境配置的制品分发服务；手册不固定主机名、目录、私有 URL 或凭据。上传前后计算文件摘要并确认文件可下载，失败时保留本地制品并报告，不覆盖无版本信息的固定文件名。

Webapp 发布后检查入口 HTML、静态资源和 Server Public URL 配置；APP 发布后在受控设备下载对应 flavor，安装并确认版本信息。回滚只替换对应静态资源或 APK，不修改 Server 数据库或 Daemon 配置。
