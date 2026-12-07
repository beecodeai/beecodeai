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
- Server 健康探针：`/api/server/health`（完整状态）与 `/api/server/liveness`（进程身份）同时接受 `GET` 与 `POST`，方便发 POST + JSON 比较麻烦的调用方；其余第一方接口只接受 `POST`；
- Daemon 健康探针：`GET /api/daemon/status`；
- Runtime Worker 的 `/api/worker/{action}` 进程内私有控制面；
- **Server→Daemon 反向 WebSocket 隧道**（见 §6）。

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

## 6. Server→Daemon 传输：反向 WebSocket 上的 HTTP/2 隧道

Server 不再向 Daemon 拨号。Daemon 主动出站连接 Server 的 `ws(s)://<server>/api/ws/daemon`，WS 字节流承载一条标准 **HTTP/2** 双工连接（Server = h2 client，Daemon = h2 server）。隧道内仍按 §1 的 Daemon RPC 路径（`POST /api/daemon/{module}/{action}`）调用，authority 固定为 `daemon.tunnel`；Server 按 `computerId` 在内存索引里定位隧道，不使用 Daemon 地址。

- **连接即注册**：WS 升级请求带 `Authorization: Computer <computer token>` 与身份头 `x-beecodeai-computer-id`、`x-beecodeai-instance-id`（可选 `x-beecodeai-platform`、`x-beecodeai-arch`、`x-beecodeai-build`）。Server 校验 token 与 `deletedAt` 后，先执行注册 CAS 提交 `computers.instanceId`，再以既有 wire 路由 `computer/verify` 作就绪探测。probe 晚于落库，保证 Daemon 只在收到 probe 成功后才开始的心跳必然看到已提交实例；probe 失败或连接已断开时把注册 CAS 回退到提交前的值，不保留半提交状态。
- **拒绝用 WS close code 表达**：`4401 ComputerTokenInvalid`、`4403 ComputerDeleted`、`4409 DaemonInstanceSuperseded`（同 `computerId` 的另一活实例）。同一 `computerId` 只保留一个活隧道。
- **无直连回退**：隧道不在即 `ComputerOffline`；`computer/status` 的 online 由活隧道判定。
- **错误语义**（沿用 §3 错误信封与稳定 `code`）：传输层失败映射为 `ComputerOffline`（HTTP 503）、`DaemonTimeout`（504）、`InvalidDaemonResponse`（502）；Daemon RPC 的 `code` 原样透传。Server 本地并发队列溢出为 `DaemonBusy`（HTTP 503，body `{code:"DaemonBusy"}`），不发给 Daemon；`session/messagesStream` 以 subscribe-response 错误帧透传同一 code。
- **并发上限在应用层**：Bun 的 `node:http2` 忽略 `peerMaxConcurrentStreams` 等 option，故由 Server 按 computerId 限流——RPC 短流在途 256、排队 512（队列满即 `DaemonBusy`，排队超时 `DaemonTimeout`）；`session/messagesStream` 等长连订阅单独计数（保护上限 1024），不占用 RPC 槽，避免数据面饿死控制面。
- **心跳与重连**：仅用 WS 协议级 ping/pong（每 10s 一轮，连续 2 次无 pong 关闭，约 20–30s 判死）；Daemon 断线按退避重连；Server 重启后隧道重建，`computer/status` 恢复 online。
- **预算约定**：设备端单个 RPC 默认 30s（`BEECODEAI_SERVER_DAEMON_TIMEOUT_MS`），只覆盖到响应头；流式响应（`workfile/read`、`skill/read`、`session/messagesStream`）在响应头之后不设总时限，由调用方取消收口。正常耗时超过 30s 的非流式接口必须在该路由显式声明预算（当前 3 个：`usage/generate` 60s、`codebuddy/authStart` 20s、注册就绪 probe 10s）。Daemon→Server 控制面调用 20s/次，失败重试 1 次、间隔 100ms。
- **已知长尾**：宿主机内存/IO 抖动时单个 handler 可能远超 30s（实测 `runtime/resource` 100.6s、`session/stop` 37.1s）；Server 按预算返回 DaemonTimeout，Daemon 仍会完成，不为长尾单独放宽预算。

## 7. 兼容性

**部署顺序**：Server 先上线，客户端（Web / App）与接入器随后升级到最新版本。接口变更按下面的规则处理，不为版本差异加码。

- **不为旧版本维护代码分支**：不保留旧版 RPC 别名、参数兼容或降级 / 回落分支；不做版本协商、能力探测、双写。接口变更直接改契约（路径、方法、字段、错误码）。
- **同一契约内的增量属于协议演进，不算版本兼容**：新增字段、新增事件类型时，旧端忽略不认识的内容（宽进严出）。接入器按机队分批升级（见 `deployment-runbook.md` §5：第 1 轮在 Server 启动后 10 分钟，并发软上限 2 台，机队大时要几十小时），这段窗口靠这一条保证可用。
- **旧数据**用部署时的一次性迁移转换，不在代码里长期保留旧数据兼容分支。

边界：第一条管「给旧版本补一套入口」——新路径、新参数只存在于新版本，不要求旧版本认识；第二条管「同一个入口上新旧版本共存」——已有接口上的新增字段、新增事件类型必须让旧端能忽略。滚动机队窗口里旧端继续发老请求是预期行为，不因此增加校验或拒绝未知内容。
