# Webapp / APP 部署手册

Android APP 是独立制品；Web 静态资源当前由 Server 镜像构建并随 Server 一起发布。构建使用现有 `node deploy/build-app.mjs --deployment <代号>` 或全量构建入口，产出 APK 以及供 Server 镜像使用的 Web 构建结果。

APK 按 Build ID 生成版本化文件名，上传到部署环境配置的制品分发服务；手册不固定主机名、目录、私有 URL 或凭据。上传前后计算文件摘要并确认文件可下载，失败时保留本地制品并报告，不覆盖无版本信息的固定文件名。

Server 镜像发布后检查入口 HTML、静态资源和 Server Public URL 配置；APP 发布后在受控设备下载对应 flavor，安装并确认版本信息。Web 回滚随 Server 镜像回滚；APK 回滚只替换对应版本文件，不修改 Server 数据库或 Daemon 配置。
