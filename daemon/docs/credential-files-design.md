# Credential 文件型 Secret 存储与物化

## 背景与目标

BeeCodeAI Credential 原本只有 SQLite `env_text`（`.env` 文本）。example Vertex service-account 调研暴露了对 **文件型 secret**（JSON / PEM / 证书等）的安全交付需求。

本任务为 BeeCodeAI 增加可复用的文件型 Credential 能力：

- 一个 Credential 可同时包含 `env_text` 与多个具名文件（文本或 Base64 二进制）
- 文件内容不经过 CLI argv、普通 env、评论、Agent prompt 或默认 JSON 响应
- 任务引用后安全物化到任务私有目录，程序按稳定路径读取
- 现有 env credential 完全兼容

本任务不实现 example 任何代码，不导入/测试真实 service-account，不扩展成 KMS/Vault。

## 数据模型

`credentials` 表保持不变（`env_text` 继续使用）。新增 `credential_files` 表：

| 列 | 类型 | 说明 |
|---|---|---|
| `id` | INTEGER PK AUTOINCREMENT | 内部行标识（仅 get/list 元数据返回，不参与写接口） |
| `credential_id` | TEXT NOT NULL | 所属 Credential；无物理外键（项目规范），删除时应用层级联 |
| `name` | TEXT NOT NULL | Credential 内文件业务身份，也即任务目录中的实际文件名 |
| `content` | TEXT NOT NULL | `utf8` 模式为文本；`base64` 模式为规范 RFC 4648 Base64 |
| `content_encoding` | TEXT NOT NULL | `utf8` \| `base64` |
| `size_bytes` | INTEGER NOT NULL | 服务端按最终物化字节计算 |
| `created_at` / `updated_at` | INTEGER NOT NULL | epoch ms；内容未变时不更新 updated_at |

`UNIQUE(credential_id, name)` + `idx(credential_id)`。迁移只建表，不触碰既有 `env_text`（旧数据天然兼容）。

**为何用子表而非 JSON 列**：文件是界面中可独立查看/编辑/删除的对象，子表使默认列表查询完全不读 content，公开/私有 DTO 边界清晰，快照替换可按 name upsert。

## API 契约

见 [api-contract-task-driven.md](api-contract-task-driven.md#credential-api)。要点：

- **list**：摘要（含 `env_configured` 与文件元数据 `id/name/content_encoding/size_bytes`），不含 secret
- **get**：完整对象（`env_text` + 所有文件 `content`），编辑页使用
- **create/update**：接收 `env_text` + `files[{name, content, content_encoding}]`（**不接收 id**）；返回摘要
- **update files 语义**：省略=文件不变；`[]`=清空；非空=完整快照。文件按 name upsert（删除缺失名、同名替换、新增），last-write-wins
- **删除**：Credential 删除时级联删除文件行（同事务）

## 编码与校验合同

- 单文件最终物化字节 ≤ **100 KiB**（100\*1024），env_text ≤ 100 KiB，单个 Credential ≤ **32 个文件**
- **utf8**：content 为普通 Unicode 文本，物化时按 UTF-8 编码；大小按 UTF-8 字节计
- **base64**：客户端提交前全局去除空白（`/\s+/gu` 替换为空）；服务端只校验不修改：`Buffer.from(content,'base64').toString('base64') === content`，按解码字节计大小；通过后原样存储
- 文件名：1-128 ASCII，`[A-Za-z0-9][A-Za-z0-9._-]*`，拒绝路径分隔符、`.`/`..`、控制字符、重复名
- `size_bytes` 一律由服务端计算，客户端传入值不可信
- 错误只返回字段/类别，不含内容片段

## 物化与生命周期

触发点沿用现有机制（session start、comment mention 物化），清理沿用现有 TTL 兜底；**不新增**更新后跨任务失效、活动任务重建、启动扫描或即时解绑清理。

物化路径由 daemon 的 `taskCredentialEnv` / `taskCredentialFile` 计算，并以精确绝对路径写入 Agent 凭证上下文；Worker 不通过环境变量重建路径。

```
{daemon 数据目录}/tasks/{taskId}/credentials/{credentialId}.env        # env（0600）
{daemon 数据目录}/tasks/{taskId}/credentials/{credentialId}/{filename} # 文件集合（目录 0700、文件 0600）
```

安全写入：

- 目录创建/校验为 0700 普通目录；拒绝 symlink、非目录、错误 owner
- 同目录随机临时文件 `O_CREAT|O_EXCL|O_WRONLY`（0600）创建 → 写入 → `fsync` → `chmod 0600` → `lstat` 校验 → `rename` 原子替换
- 失败清理临时文件，读者只会看到完整旧文件或完整新文件，绝无半写
- 物化时二次校验文件名安全、size_bytes 与内容一致

## 日志与安全边界

- `credential/get` / `create` / `update` 的 HTTP 请求与响应日志**禁止记录 body**（只记 method/rid/status/bytes），因请求/响应含 env_text 与文件 content
- WebSocket、事件、Agent prompt、评论、telemetry 不携带 secret 内容
- Agent prompt 的 credential 节点只暴露 instructions、env-file 路径、env-vars 变量名、文件路径与文件名，明确"直接读文件勿 source"；不含任何内容字节
- **不做应用层加密**：SQLite/WAL 与任务目录依赖 daemon 主机权限保护（0600/0700），非 Vault/KMS；`get` 返回完整内容是该产品决策，daemon API 属于受信访问边界

## CLI 与 Web

- CLI：`--env-file <path>` 从文件读 env_text（旧 `--env-text` 兼容保留）；`--file <path>`（可重复）从本地文件加载（utf8 可严格解码→utf8，否则→base64），name 取 basename；`update` 文件操作为增量语义（内部 get 完整快照 → 按 name 合并 → 提交完整快照），合并内容不打印
- Web：SDK 类型拆分 `CredentialSummary` / `CredentialDetail`；编辑页"凭证文件"区域支持新建文本、上传（自动 utf8/base64 判断、可切换）、内容默认折叠+眼睛显隐、删除标记可撤销、统一保存提交完整快照；前端校验改善体验，后端为最终真值

## 迁移

`0036_aberrant_avengers`：仅 `CREATE TABLE credential_files` + 两个索引。测试覆盖：旧库（应用全部前置迁移 + 含明文 env credential）应用 0036 后表存在、env_text 原样保留、可插入/查询文件行。

## 明确不做的事

- 不实现 example 任何 provider/部署
- 不做应用层加密 Vault/KMS（master key bootstrap/rotation 需独立设计，不能把 key 存回同一 SQLite）
- 不做文件级独立 CRUD 接口（文件随 Credential 快照管理）
- 不做传输层 TLS/API 认证（生产应依赖受信网络/VPN，属独立安全项目）
