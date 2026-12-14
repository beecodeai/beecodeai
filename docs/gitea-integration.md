# Gitea 接入

BeeCodeAI 对 Gitea 的支持：评论/文档里的 Gitea MR 链接出 PR 卡片，`beecodeai pr`（view / create / list / merge / close / update）可用，Agent 可用 Gitea CLI（`tea`）创建/评审/合并。adapter 在 daemon 端调用 Gitea 官方 CLI `tea`，**不写平台 HTTP adapter**；`tea` 缺失时由 daemon 从 Gitea 官方 `dl.gitea.com` 取最新版本并下载安装，不做本地哈希绑定（需外网；完全离线环境请手工安装，见「设备 Gitea 身份（自动配置）」）。

## 识别规则

Gitea MR 链接形如 `http(s)://<host>/<owner>/<repo>/pulls/<number>`：

- host 不是 `github.com`、也不是 `gitee.com`；
- 路径恰好 4 段（`owner/repo/pulls/number`）；
- 数字为正整数。

http 与 https 都识别，端口保留。**子路径部署不支持**（如 `https://host/gitea/owner/repo/pulls/1`，5 段不识别）。

## 认证：使用 Gitea CLI（tea）的登录态

adapter 的认证复用 **daemon 主机**上 Gitea CLI（`tea`）的登录态，有两条配置路径：

1. **手工配置**：客户自行安装并登录 `tea`，例如：
   ```bash
   tea login add --name <名称> --url http://<host>:<port> --token <访问令牌>
   ```
2. **设备自动配置**：设备 owner 在 App「我的 → 内置 Gitea」登录一次后，在电脑详情页「配置 Gitea 身份」一键完成 tea 安装与登录（见「设备 Gitea 身份（自动配置）」）。

BeeCodeAI 读取 tea 自己的 `config.yml`（Linux `$XDG_CONFIG_HOME/tea/config.yml` 或 `~/.config/tea/config.yml`；macOS `~/Library/Application Support/tea/config.yml`；Windows `%LOCALAPPDATA%\tea\config.yml`）的 `logins[]`，按 `new URL(login.url).host` 与 MR 链接的 host 精确匹配；同一 host 多条命中时按 `beecodeai-` 前缀 → `default: true` → 先出现 的顺序选择。

约定：

- adapter 通过 `tea api --login <name> ...` 取数与合并；**BeeCodeAI 只读 login 名称，不读取、不保存、不 materialize token**（token 由 tea 自己管理）。
- **匹配不到该 host 的 tea 登录时直接按「未认证」失败，不会回退到 tea 默认登录**——避免请求打到另一台 Gitea。
- 访问令牌需要有目标仓库的读写权限；设备自动配置的 token 为 `all`，即设备 owner 在 Gitea 的全部权限（仓库、issue/PR 评论、标签、组织、包、通知等），仍受该用户在各仓库/组织中的角色限制，不会多于本人权限。

**git clone/push 认证**：设备自动配置会为目标 host 写入 `~/.netrc`（machine 名不含端口），clone/push 直接复用（见「本机写入」）；手工配置的机器仍按 OS 登录环境（`.netrc`、git credential helper 或 SSH key）单独配置。

## Agent 工作流

- 创建/评审/合并 PR：客户在 daemon 主机安装并登录 `tea` 后，Agent 可直接使用 `tea pulls ...`（`tea pr create` 会先读仓库 labels，需要 issue 读权限，设备 token 的 `all` 已覆盖）。
- 受控合并：`tea pulls merge` 已纳入 BeeCodeAI command-guard，与 `gh pr merge` / `glab mr merge` 一致，需要任务特权；Windows 不渲染 guard wrapper，该拦截仅在 POSIX 生效。
- 查看/创建/列出/合并/关闭/更新用 `beecodeai pr view|create|list|merge|close|update`，由 BeeCodeAI 授权并审计；合并方式使用目标仓库的设置（Gitea 读 `default_merge_style`，GitHub / GitLab 跟随仓库设置），产品不覆盖。Gitee 接口不提供仓库合并设置，固定 merge（仓库禁用 merge 时透传平台报错）。Gitea 无原生 draft PR，`pr create --draft` 用 `WIP:` 标题前缀表达。

## 前置条件

- Gitea 实例已部署且 daemon 主机网络可达；数据库使用 PostgreSQL，手工部署见 [deployment-runbook.md](./deployment-runbook.md) §4.1。
- `app.ini` 的 `[security] SECRET_KEY` 必须显式设置；为空时 Gitea 用公开默认常量。
- daemon 主机已安装 `tea` 并完成该实例登录（可手工，也可由设备 owner 在电脑详情页一键自动配置）。
- 访问令牌具备仓库读取/合并权限。

## 失败排查

| 现象 | 处理 |
|---|---|
| Gitea 尚未登录 | 在 daemon 主机对目标实例完成 `tea login`；确认 `tea login list` 里有该 host（BeeCodeAI 按 host 匹配，不会用默认登录兜底） |
| Gitea 工具未安装 | 在电脑详情页「配置 Gitea 身份」自动安装（daemon 从 `dl.gitea.com` 读取最新版本并下载，需外网；不校验哈希）；或在 daemon 主机手工安装 Gitea CLI（`tea`） |
| Gitea 暂时无法访问 | 检查 daemon 主机到 Gitea 的网络与地址 |
| Gitea 请求超时 | 检查网络延迟；adapter 单次 `tea` 调用上限 15 秒，Server 到 Gitea 的 API 请求上限 5 秒 |
| Gitea 资源不存在或不可见 | 仓库路径/编号是否正确；私有仓未带有效登录时 Gitea 隐藏存在性也会返回 404 |
| 合并被拒：变更与目标分支没有共同历史 | 分支不是从目标分支克隆的（例如在空目录 `git init` 后提交）。clone 目标分支后重新提交并发起新变更；原变更无法通过合并修复 |

## 边界

- 不支持带子路径（`ROOT_URL` 含 path）的 Gitea 部署。
- 无独立 merge-state：无法区分「冲突」与「被规则阻止」，统一显示「平台判定暂不可合并」；`merge_base` 为空（无共同祖先）是唯一例外，会单独给出原因。
- `tea` 的 `insecure`（自签名 TLS）由 tea 自身处理，BeeCodeAI 不改其 TLS 行为。

## 作为 OIDC 登录源（BeeCodeAI 为 IdP）

BeeCodeAI Server 是唯一身份源，Gitea 作为 OIDC RP。部署顺序是硬前置：

1. **先上线 Server，并确定 `BEECODEAI_SERVER_PUBLIC_URL`**：它是 Server 唯一对外 origin，也是 OIDC issuer；必须被「实际使用 SSO 的一方」（同机浏览器或手机 App）与 Gitea 服务端都可达——Gitea 的 `add-oauth` 会立即请求 discovery，token / userinfo 也由 Gitea 服务端发起。`localhost` / `127.0.0.1` / `::1` 在「同机浏览器 + 同机 Gitea」下可用，但手机 App 可能打不开；Server 不因此阻断 OIDC，只在 Git 配置页给出中性提示。
2. 在「系统管理 → Git 配置」填 Gitea 地址、服务令牌、登录源名（默认 `beecodeai`）、OIDC 客户端 ID / 密钥；**OIDC 客户端 ID 默认 `beecodeai`，必须与下面 `add-oauth --key` 的值逐字一致；客户端密钥必填（可用 `openssl rand -hex 32` 生成随机值填入，`add-oauth --secret` 要用同一个值），未填前 OIDC 视为未配置**；保存后立即生效，无需重启 Server。Gitea 地址只填到域名和端口（不支持子路径）；服务令牌是 Gitea 管理员账号的访问令牌（建议 all scope），页面上的「连接测试」会用它请求 `GET /api/v1/version` 与 `GET /api/v1/user` 校验 `is_admin`。Gitea 地址为空的部署，App 不展示「我的 → 内置 Gitea」入口与「内置 Gitea」代码库类型；保存配置后立即恢复。
3. 在 Gitea 配登录源（无 REST API，只能 CLI 或管理后台）：

```bash
gitea admin auth add-oauth \
  --name beecodeai \
  --provider openidConnect \
  --auto-discover-url "<PUBLIC_URL>/.well-known/openid-configuration" \
  --key beecodeai \
  --secret "<第 2 步填入的 OIDC 客户端密钥>" \
  --scopes openid,profile,email \
  --group-claim-name groups \
  --admin-group beecodeai-superadmin
```

`--group-claim-name groups` / `--admin-group beecodeai-superadmin` 让产品超管 SSO 登录后自动成为 Gitea 站管；非超管登录会同步为非站管。

容器部署时，在宿主机用 `docker exec -u git <容器名> gitea admin auth add-oauth ...` 执行；以 root 运行 `gitea admin` 会被 `mustNotRunAsRoot` 拒绝。

`app.ini` 对应段：

```ini
[oauth2_client]
ENABLE_AUTO_REGISTRATION = true
USERNAME = preferred_username
REGISTER_EMAIL_CONFIRM = false
ACCOUNT_LINKING = login

[service]
DISABLE_REGISTRATION = true
ALLOW_ONLY_INTERNAL_REGISTRATION = false
ENABLE_PASSWORD_SIGNIN_FORM = true
ENABLE_BASIC_AUTHENTICATION = false
```

`ENABLE_PASSWORD_SIGNIN_FORM=true` 是默认值：账号密码登录保留；公开注册入口由 `DISABLE_REGISTRATION=true` 关闭。`admin` 不再需要手工绑定 SSO；首次安装和升级都不需要临时开/关密码窗口。超管第一次 SSO 登录会自动建号并成为 Gitea 站管（见上面的组映射配置）。

回调地址固定为 `{GITEA_URL}/user/oauth2/{源名}/callback`，Server 据此计算 OIDC `redirect_uri` 白名单；App 内 WebView 的登录入口 `{GITEA_URL}/user/oauth2/{源名}` 也已在交接白名单内。App 通过 `oidc/ssoTicket` 拿一次性交接 URL，URL 的 origin 固定为 issuer（`PUBLIC_URL`）。

PR sheet 页头的「变更 #N · 仓库」等入口会带 `returnTo`（必须是内置 Gitea 同源页面）再取 ticket；Server 只把 path + query + hash 存进一次性 ticket，`/oauth/sso` 交接后 302 到 `{GITEA_URL}/user/oauth2/{源名}?redirect_to=<路径>`，登录完成回到原页面。`redirect` 白名单仍只包含登录入口与回调；外部 Gitea / 未配置 SSO 时客户端直接打开链接。SSO 交接 URL 的打开方式与「我的 → 内置 Gitea」一致（App 内 WebView / 浏览器新标签页）。

说明：

- 自动建号写 `login_name = sub`（= BeeCodeAI `users.id`），`username = preferred_username`；`sub` 不可变，是身份锚点。
- 超管映射：IdP 在 `groups` claim 中返回 `beecodeai-superadmin`（仅 `users.isSuperAdmin=true`）；Gitea 登录源必须配 `GroupClaimName=groups`、`AdminGroup=beecodeai-superadmin`。每次 SSO 登录同步 `is_admin`，非超管会取消站管。
- IdP 会话是 HMAC 签名 Cookie（HttpOnly / SameSite=Lax / 8 小时），载荷绑定 `authSessionId` + 签发时间，不落库；每次 `/oauth/authorize`、`/oauth/interaction` 都校验对应登录会话未撤销、未过 90 天绝对有效期且用户 active。登出、改密（其它设备）、管理员撤销会话、停用账号后，对应旧 Cookie 立即无法换取 Gitea 登录；未被撤销的其它设备不受影响。
- 撤销 IdP 会话不会立即踢掉已登录的 Gitea 浏览器会话：Gitea 使用自己的会话 Cookie，残留时长取决于 Gitea 自身会话策略（1.27 默认 `[session] SESSION_LIFE_TIME=86400` 秒，本部署未覆盖该键）。OAuth 登录走 `regenerateSession`，不设 remember-me；`LOGIN_REMEMBER_DAYS`（默认 31）只影响密码登录。需要立即踢出时，在 Gitea 停用该用户或清理其会话。
- 凭据变更后 Server 自动重建 provider，无需重启；签名密钥 SecretBox 加密持久化，`/oauth/jwks` 重启不变。
- Server 内存 adapter 重启会丢 in-flight 授权码，用户重新登录即可。

## 设备 Gitea 身份（自动配置）

无需客户在每台电脑上手工登录：设备 owner 在「我的 → 内置 Gitea」完成一次 Gitea 登录后，即可在电脑详情页「配置 Gitea 身份」一键完成本机配置（写入凭据、安装 tea、登录 tea）。

Server 只读 2 个配置键（Gitea 地址 + 服务令牌，不耦合 OIDC 键）；鉴权两道门：Human/特权执行者 + 设备 owner/超管。

### RPC 合同

六个接口**同形**，都返回同一个 `GiteaStatus`：

```text
computer/giteaConfigure { computerId } → GiteaStatus                        // 先解析 owner + 轮换 token，再调 daemon；耗时可到分钟级
computer/giteaStatus    { computerId } → GiteaStatus
computer/giteaClear     { computerId } → GiteaStatus                        // 清除后状态
daemon/gitea/configure  { giteaUrl, giteaUsername, token, gitUserName, gitUserEmail } → GiteaStatus   // 立即返回 status="configuring"
daemon/gitea/status     { giteaUrl?, gitUserName?, gitUserEmail? } → GiteaStatus
daemon/gitea/clear      { giteaUrl, gitUserName?, gitUserEmail? } → GiteaStatus
```

daemon `configure` / `clear` 的入参带设备 owner 的 `gitUserName` / `gitUserEmail`，用于计算 `gitIdentity` 三态。

### GiteaStatus

```ts
GiteaStatus = {
  status: "not-configured" | "configuring" | "partial" | "ready",
  giteaUsername?: string,   // 从 ~/.netrc 的 login 读出
  tea: "missing" | "installed" | "loggedIn",
  gitIdentity: "unset" | "setOwner" | "setOther",
  messages: { level: "info" | "warning" | "error", code: string, message: string }[],
  step?: "queued" | "netrc" | "git-identity" | "tea-install" | "tea-login",  // 仅 status=configuring
}
```

- `status` 由 daemon 从设备事实单一推导，Server 不重算：
  - `configuring`：有配置任务在跑（`step` 有值）；
  - `not-configured`：无本机凭据（`~/.netrc` 无该 host）；
  - `partial`：有凭据，但 `tea != loggedIn` 或 `gitIdentity == unset`；
  - `ready`：有凭据 + `tea == loggedIn` + `gitIdentity != unset`；
  - 任务失败不新增态：按磁盘事实给 `not-configured` / `partial` / `ready`，失败原因在 `messages`（已有凭据可能仍是 `ready`）。
- `gitIdentity` 三态：`unset`（name 或 email 为空）、`setOwner`（与设备 owner 一致）、`setOther`（已设置但与 owner 不同，中性事实，不产生 warning）。
- `messages` 排序 `error → warning → info`；`error` 只保留最近一条、成功一次后清空。message 按当前事实和最近一次动作组装：tea 未安装 / 未登录两项 warning 按事实重算；git 身份 `kept` / `failed` 与 Server 侧 warning 来自最近一次 configure / clear。
- Server 侧失败（配置缺失 / Gitea 用户解析 / token 代建、撤销）合并进 `messages`（形状不变）；权限、入参、daemon 传输等走 RPC error（见下）。

### 配置流程

- **daemon `gitea/configure` 异步**：立即返回 `status="configuring"` + `step`；进程内单飞，已有任务在跑时直接返回当前 step，不重复下载。
- **Server `computer/giteaConfigure` 同步**：先解析设备 owner 的 Gitea 用户、删除旧 token 并代建新 token（每个 Gitea API 请求 5s，最坏约 115s），再调 daemon `gitea/configure`（daemon 传输超时 120s）。前置失败（Gitea 地址未配置 / 缺服务令牌 / 用户不存在 / 建 token 失败）直接返回 daemon 当前 `GiteaStatus` + error message，此时 `status` 可能是 `not-configured` / `partial` / `ready`，**不一定是 `configuring`**。
- 后台步骤：`queued → netrc → git-identity → tea-install → tea-login`；`clear` 或 Gitea 地址变化会作废旧任务（generation），旧任务不覆盖新状态。
- 任务总期限 **240s**：任务启动时记 deadline，**每一步开始前检查剩余时间**；超时标记任务失败，`messages` 加 error `gitea_configure_timeout`（message 带当前 step），`status` 按磁盘事实。
- 分步超时：tea 下载 **90s**（覆盖整个下载含 body）、git 命令 20s、tea login **30s**、Server 到 Gitea 请求 **5s**。
- 不做取消；进程重启丢「进行中」，`status` 按磁盘事实重算。
- 电脑页在配置中每 **3s** 轮询 `computer/giteaStatus`，`status != configuring` 即停，另设 **5 分钟**硬上限；**点击配置后必须立即显示「配置中」，不能等 RPC 返回**（Server 这条同步 RPC 可能到分钟级）。

### 本机写入

- `~/.netrc`（0600）：`machine <hostname>`（**不含端口**，libcurl 按 hostname 匹配）只替换该 host 的块，保留其它 machine；clone/push 直接复用。
- 全局 git 身份：**只补缺失、不覆盖**。读全局 `user.name` / `user.email`：
  - 两项都存在 → 一个字节都不写，产出 info `gitea_git_identity_kept`；
  - 任一缺失 → 只补缺失项（用设备 owner 的 displayName / email）；
  - 写后重读，映射为 `gitIdentity` 三态。
- tea：先查 PATH；缺失时从 Gitea 官方 `https://dl.gitea.com/tea/version.json` 取最新版本，按平台/架构下载 `https://dl.gitea.com/tea/<version>/tea-<version>-<os>-<arch>[.exe]`，不校验哈希，直接原子落到产品 bin（Linux/macOS `~/.local/bin`、Windows `%USERPROFILE%\.local`，可执行）。安全模型是信任 HTTPS + 官方源。Android 例外：`tea` 随手机运行时发布（Termux 包），daemon 在 PATH 里直接命中，不走这条下载。然后用官方 `tea login add` 写入，**不调用 `tea login default`**，不改用户其它登录。

### 命名空间

`beecodeai-` 是产品保留命名空间：设备 login 名固定为 `beecodeai-<host>`（含端口，重装/换 owner 同名覆盖）。clear 会清除全部 `beecodeai-` 前缀 login；客户自己恰好同前缀的 login 也会被视为保留命名空间一并清除。adapter 选登录时优先 `beecodeai-` 前缀，其次 `default`，再次先出现。

### 清除

`computer/giteaClear` **先清本机、再撤远端**：

1. daemon 清除目标 host 的 `~/.netrc` 条目与所有 `beecodeai-` 前缀 tea login；
2. 本机没清干净 → error `gitea_device_not_cleared`，Server **跳过远端撤销**（避免本机仍有凭据、远端已失效）；
3. 本机清干净后，Server 用服务令牌撤销设备的 Gitea token；撤销失败（服务令牌缺失/无效、不可达、删除失败）→ warning `gitea_token_not_revoked`，本机已清。

### 转手 / 删除

`computer/delete` 不再同步调 Gitea：删除请求只软删产品行，并在同一事务登记一条 `computer` 撤权待办；后台 worker 撤销该设备的 `beecodeai-<id>` Gitea 令牌，失败自动重试。删除不被 Gitea 可达性阻塞；转手前仍建议先执行「清除 Gitea 身份」。

### messages 与错误码

`giteaConfigure` / `giteaClear` 的 Gitea 侧失败以 `messages` 返回（HTTP 200），不是 RPC error；`giteaStatus` 只回读 daemon 当前状态、不调 Gitea。同一 code 在 `gitea/testConnection` 这类 RPC 才用 HTTP 状态返回。

`messages[].code` 与 `level`（level 决定界面颜色与「重试」入口）：

| code | level | 场景 |
|---|---|---|
| `gitea_not_configured` | error | Gitea 地址未配置 |
| `gitea_config_incomplete` | error | 配置不完整（缺服务令牌等）或 Gitea 地址非法 |
| `gitea_service_token_invalid` | error | 服务令牌权限不足 |
| `gitea_unreachable` | error | Gitea 不可达 |
| `gitea_user_not_found` | error | 设备 owner 在 Gitea 无用户（需先在「我的 → 内置 Gitea」登录） |
| `gitea_token_create_failed` | error | 代建设备 token 失败 |
| `gitea_daemon_configure_failed` | error | daemon 写入失败（无法解析 HOME / 写 .netrc 失败等） |
| `gitea_device_not_cleared` | error | 本机凭据未完全清除 |
| `gitea_configure_timeout` | error | 配置超过 240s 总期限 |
| `gitea_tea_missing` | warning | tea 未安装，PR 功能不可用 |
| `gitea_tea_login_missing` | warning | tea 未登录，PR 功能不可用 |
| `gitea_git_identity_failed` | warning | 未找到 git 或设置全局 git 身份失败 |
| `gitea_token_not_revoked` | warning | 本机已清除，但远端令牌未撤销 |
| `gitea_git_identity_kept` | info | 本机已有全局 git 身份，已保留 |

这些 RPC 自身还会返回 RPC error：`PermissionDenied`(403) 无权配置、`InvalidParams` 入参非法、`ComputerOffline` / `DaemonTimeout`（电脑离线 / daemon 超时）、`gitea_daemon_configure_failed`(502) daemon 版本过旧或操作失败；`AccountNotFound`(401) 只在 `computer/giteaConfigure` 抛（设备 owner 账号不存在的防御分支；`ownerUserId` 非空且无删除路径，正常不可达）。`gitea/testConnection` 另按 RPC error 返回 `gitea_config_incomplete`(400) / `gitea_service_token_invalid`(401) / `gitea_unreachable`(503)。

### 本地验收（隔离环境）

设备凭据会写 `$HOME`（`.netrc`、`.gitconfig`、tea config）并安装 PATH 中的 tea，验收必须在**隔离 HOME** 下运行，禁止用宿主或生产 HOME。可审计的最小步骤：

```bash
# 1) 隔离环境：临时 HOME + 干净 PATH + 独立 BEECODEAI_DIR
export ACC="$(mktemp -d)"
export HOME="$ACC/home"
export BEECODEAI_DIR="$ACC/beecodeai"
export PATH="$HOME/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
mkdir -p "$HOME/.local/bin" "$BEECODEAI_DIR"

# 2) 写入前 guard：HOME 不在临时根下就退出
case "$HOME" in
  "$ACC"/*) ;;
  *) echo "refusing to run acceptance outside $ACC" >&2; exit 1 ;;
esac

# 3) 跑 configure：giteaUrl 指向被测 Gitea；tea 安装会访问 dl.gitea.com 的 version.json 与二进制（离线环境需先手工装 tea）
#    验收脚本须显式设置 process.env 或给 daemon 服务传 environment
#    configure 异步：必须轮询 status 到 status != "configuring" 再跑 clear / 断言，
#    否则会在配置任务未结束时清理，结果不可信

# 4) 清理：删除临时目录，并确认宿主 ~/.netrc、tea login、全局 git 身份未被改动
rm -rf "$ACC"
```

注意：

- 只把工作目录设为临时 HOME 不够：`getLoginEnvironment` 读的是 **daemon 进程 env**，脚本必须显式设置 `process.env.HOME` 或给服务传 `environment`。
- 若误写宿主：恢复 `git config --global user.name/user.email`，删除误加的 `~/.netrc` machine 块与 `beecodeai-*` tea login；全局 git 身份原值可能不可还原，需从别处确认。

## 代码同步（Gitea push mirror）

- 一个内置 Gitea 代码库可添加多个同步目标；配置以 Gitea 为唯一真源，BeeCodeAI 不落库。
- 添加时手填目标 URL、用户名、访问令牌；令牌只写入 Gitea 的 remote URL，BeeCodeAI 不保存、不回显、不回填；列表/接口/审计都拿不到 token。
- 固定 `interval="2h"` + `sync_on_commit=true`（Gitea 默认 8h，必须显式传）；代码提交后同步，2 小时兜底。
- REST 只有整仓 `push_mirrors-sync`，没有单条同步；后台执行，超时按 `mirror 数 × 300s + 60s`，不主动短超时（客户端断开会让 Gitea 提前结束且状态不落库）。
- 前端轮询窗口与服务端超时解耦：固定 60s，超过后停轮询并提示「仍在后台同步，稍后刷新」；轮询请求异常提示「结果未知，稍后刷新」。两者都不谎报成功，用户可手动刷新。
- 200/422 都重新拉列表，按每条 `last_error/last_update` 展示；422 不当整体失败。同步中添加目标会排队，当前结束后补跑一次。
- 删除代码库前停全部 mirror；Gitea 不可达、服务令牌失效、镜像功能关闭、**未配置或配置不完整**时 fail-closed，删除被拒绝，文案按原因区分。删除团队沿用原行为：未配置或地址非法时按没有可停的 mirror 处理。
- `repoMissing` 只让「代码同步」页签报错，代码库其它页签照常可用；空源仓不特殊处理。
- 审计 action 为 `repo/pushMirrorAdd` / `repo/pushMirrorDelete`，含完整目标 URL（不含凭据，URL 本身禁止带 user:pass）、remoteName、username；不记 token。
- 不做 pull mirror / bridge / SSH / LFS / Wiki；团队与成员访问以艺爪为真源，由 `gitea-team-sync` 同步到 Gitea。

## 撤权与收敛（Outbox）

- 产品动作（停用/启用账号、升降超管、删设备、团队成员变化、删代码库、建库/改名/换团队）在同一事务写 `giteaSyncOutbox`；提交后立即对同一对象做一次幂等收敛，成功按 revision CAS 销账；失败留行给单实例 worker，按 5s→300s 退避。
- 收敛不排队：同一对象的请求内收敛与 worker 收敛可以并发，结束前重读期望状态快照（仓库名/归属、团队名/负责人/成员、团队挂过和摘过的库），变了就按最新状态重来；不依赖进程内团队链。
- 唯一的进程内窄锁是「同库镜像增删 vs 删除/归档」；镜像操作按 repo id 定位，不按名字。
- 「系统管理 → Git 配置」只有一张「代码托管同步」卡：未配置 / 已同步 / 同步中 · 自动处理 N 条[ · K 项重试中]；最多列 5 条自动重试中的异常，没有逐条重试按钮。
- Gitea 仓库已被删除时**不入队**：`syncRepo` 不重建，只写 `repos.giteaSyncError`、清 `gitUrl`，详情页显示不可用；用户在详情页显式选择重建才创建空仓库。团队同步发现 404 同样只写 repo 错误、不入队。
- `gitea/syncAll` 是超管显式一次性对齐：先预检，再登记全部用户、已删设备、相关团队和全部未删除活库；不做启动扫描。

## 已知缺口

- 配置不可取消（HTTP 取消停不了 daemon，会留半成品）；不提供真实进度百分比，只有 `step`。
- 进程重启丢「进行中」状态，`status` 按磁盘事实；不展示 configuredAt。
- iOS 未验证；macOS / Windows 未做真机验证。
- 电脑页 3s / 5 分钟轮询与 Git 配置页 issuer 提示由 T2（44189）落地并验收；本文档按最终行为描述。
- Gitea 分支保护仍需手工配置。
- 管理页没有「哪些库的 Gitea 仓库被删」的全局清单，只能看代码库详情页或用户报障；负责人首次登录 Gitea 后也要等下一次负责人变化或手动「全部同步」才拿到仓库 admin。
