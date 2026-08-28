# HTTP API 规范

BeeCodeAI 的第一方 HTTP API 采用 **RPC 风格**，不是 RESTful API。本文是新增接口和修改现有接口时的命名与响应基线；存量接口除非有明确迁移方案，不因本文批量改名。

## 1. RPC 路径与方法

- 所有第一方 HTTP API 都以 `/api` 开头。
- Server RPC 统一使用 `POST /api/{module}/{action}`。
- Daemon RPC 统一使用 `POST /api/daemon/{module}/{action}`；健康检查使用 `GET /api/daemon/status`。
- Runtime Worker 私有控制面统一使用 `POST /api/worker/{action}`。
- `module` 和 `action` 使用 lowerCamelCase；action 表达动作或命令，例如 `session/get`、`runtime/listModels`。
- 不引入 RESTful CRUD 路径、`/api/v1` 前缀或由 HTTP verb 承载业务动作的设计。

以下是 transport 特例，不改变主 API 的 RPC 定位：

- attachment 下载与 multipart 上传；
- Session 消息 SSE；
- Server、Daemon 健康探针；
- Runtime Worker 的 `/api/worker/{action}` 进程内私有控制面。

## 2. 字段和值

- 第一方 request、query、path 和 response JSON 字段统一使用 camelCase，例如 `sessionId`、`nextCursor`。
- 业务枚举值和事件 type 可使用 snake_case，例如 `turn_running`、`assign_agent`；不要机械转换为 camelCase。
- 错误 `code` 使用 PascalCase，例如 `InvalidParams`、`SessionNotFound`。
- 第三方协议的透传 payload 保留上游原始字段名。
- 同一模块的同类参数使用一致名称。Session 标识统一为 `sessionId`，CLI 的用户参数仍可显示为 `--id`。

## 3. 成功、错误与集合

### 成功

成功响应使用 HTTP 200，并直接返回该 RPC 的 result，不额外包 `{data: ...}` 或其他通用 envelope。

普通集合返回：

```json
{ "items": [] }
```

分页集合返回：

```json
{ "items": [], "nextCursor": null, "hasMore": false }
```

领域 watermark（例如 `readThroughEventId`）可作为附加字段。删除确认使用 `{ "deleted": true }`；其他 mutation 可保留有业务语义的 `{accepted}`、`{ok}` 或 `{status}`，本规范不要求迁移存量确认响应。

### 错误

错误使用非 2xx HTTP 状态，并返回：

```json
{
  "code": "InvalidParams",
  "message": "Invalid input",
  "data": {}
}
```

`data` 可省略。未知或非法输入必须明确报错，不得静默丢弃业务数据。

## 4. 请求校验

- 新增第一方请求 schema 应拒绝未知字段（strict）。
- 只有明确承载第三方或可扩展透传对象的字段才允许 passthrough，并在 schema 附近说明原因。
- 存量接口仍有“剥离未知字段”的历史行为；修改这些接口时应通过独立迁移评估处理，不在无关改动中改变兼容语义。
- 服务端 routes/handlers 中实际注册并调用的 schema 是协议事实；禁止新增无人消费的“影子合同”。

## 5. Server 门面与 Daemon 执行层

Server 面向客户端，Daemon 表达单机执行能力，因此允许存在显式的门面映射，不要求两个层级机械同名：

| Server RPC | Daemon RPC |
|---|---|
| `computer/status` | `GET /api/daemon/status`（Server 比较返回的 Computer/进程身份） |
| `computer/resource` | `daemon/runtime/resource` |
| `computer/runtimeInfo` | `daemon/runtime/runtimeInfo` |
| `runtime/listModels` | `daemon/runtime/models` |
| `usage/generate` | `daemon/runtime/usage` |

新增映射应在调用代码和本文中记录；不要为表面一致批量迁移现有 action。
