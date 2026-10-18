# Gitea 接入

BeeCodeAI 对 Gitea 的支持：评论/文档里的 Gitea MR 链接出 PR 卡片，`beecodeai pr view/merge` 可用，Agent 可用 Gitea CLI 创建/评审/合并。adapter 在 daemon 端调用 Gitea CLI（`tea`），**不依赖 BeeCodeAI 打包的 CLI，也不写平台 HTTP adapter**。

## 识别规则

Gitea MR 链接形如 `http(s)://<host>/<owner>/<repo>/pulls/<number>`：

- host 不是 `github.com`、也不是 `gitee.com`；
- 路径恰好 4 段（`owner/repo/pulls/number`）；
- 数字为正整数。

http 与 https 都识别，端口保留。**子路径部署不支持**（如 `https://host/gitea/owner/repo/pulls/1`，5 段不识别）。

## 认证：使用 Gitea CLI（tea）的登录态

adapter 的认证复用客户在 **daemon 主机**上用 Gitea CLI（`tea`）登录后保存的登录态：

1. 在 daemon 主机安装 `tea`（Gitea 官方 CLI，由客户自行安装）。
2. 完成登录，例如：
   ```bash
   tea login add --name <名称> --url http://<host>:<port> --token <访问令牌>
   ```
3. BeeCodeAI 读取 `$XDG_CONFIG_HOME/tea/config.yml`（默认 `~/.config/tea/config.yml`）的 `logins[]`，按 `new URL(login.url).host` 与 MR 链接的 host 精确匹配；多条命中时优先 `beecodeai-` 前缀（设备自动配置的登录），其次 `default: true`。

约定：

- adapter 通过 `tea api --login <name> ...` 取数与合并；**BeeCodeAI 只读 login 名称，不读取、不保存、不 materialize token**（token 由 tea 自己管理）。
- **匹配不到该 host 的 tea 登录时直接按「未认证」失败，不会回退到 tea 默认登录**——避免请求打到另一台 Gitea。
- 访问令牌需要 `repo` 权限。

**git clone/push 认证**仍走 daemon 主机的 OS 登录环境（`.netrc`、git credential helper 或 SSH key），与本适配无关，需单独配置。

## Agent 工作流

- 创建/评审/合并 PR：客户在 daemon 主机安装并登录 `tea` 后，Agent 可直接使用 `tea pulls ...`。
- 受控合并：`tea pulls merge` 已纳入 BeeCodeAI command-guard，与 `gh pr merge` / `glab mr merge` 一致，需要任务特权；Windows 不渲染 guard wrapper，该拦截仅在 POSIX 生效。
- 查看/合并也可用 `beecodeai pr view|merge --url <MR 链接>`，由 BeeCodeAI 授权并审计。

## 前置条件

- Gitea 实例已部署且 daemon 主机网络可达（见「部署 Gitea」任务）。
- daemon 主机已安装 `tea` 并完成该实例登录。
- 访问令牌具备仓库读取/合并权限。

## 失败排查

| 现象 | 处理 |
|---|---|
| Gitea 尚未登录 | 在 daemon 主机对目标实例完成 `tea login`；确认 `tea login list` 里有该 host（BeeCodeAI 按 host 匹配，不会用默认登录兜底） |
| Gitea 工具未安装 | 在 daemon 主机安装 Gitea CLI（`tea`） |
| Gitea 暂时无法访问 | 检查 daemon 主机到 Gitea 的网络与地址 |
| Gitea 请求超时 | 检查网络延迟；单次调用上限 15 秒 |
| Gitea 资源不存在或不可见 | 仓库路径/编号是否正确；私有仓未带有效登录时 Gitea 隐藏存在性也会返回 404 |

## 边界

- 不支持带子路径（`ROOT_URL` 含 path）的 Gitea 部署。
- 无独立 merge-state：无法区分「冲突」与「被规则阻止」，统一显示「平台判定暂不可合并」。
- `tea` 的 `insecure`（自签名 TLS）由 tea 自身处理，BeeCodeAI 不改其 TLS 行为。
- `pr create` 不在本适配范围（另有任务）。

## 作为 OIDC 登录源（BeeCodeAI 为 IdP）

BeeCodeAI Server 是唯一身份源，Gitea 作为 OIDC RP。部署顺序是硬前置：

1. **先上线 Server**：Gitea 的 `add-oauth` 会立即请求 discovery，token / userinfo 也由 Gitea 服务端发起，因此 Gitea 容器必须能访问 Server，`BEECODEAI_SERVER_PUBLIC_URL` 不能只有手机可达。
2. 在「系统管理 → Git 配置」填 Gitea 地址、服务令牌、登录源名（默认 `beecodeai`）、OIDC 客户端 ID / 密钥；**OIDC 客户端 ID 默认 `beecodeai`，必须与下面 `add-oauth --key` 的值逐字一致；密钥必须手填，未填前 OIDC 视为未配置**；保存后立即生效，无需重启 Server。Gitea 地址只填到域名和端口（不支持子路径）；服务令牌是 Gitea 管理员账号的访问令牌（建议 all scope），页面上的「连接测试」会用它请求 `GET /api/v1/version` 与 `GET /api/v1/user` 校验 `is_admin`。
3. 在 Gitea 配登录源（无 REST API，只能 CLI 或管理后台）：

```bash
gitea admin auth add-oauth \
  --name beecodeai \
  --provider openidConnect \
  --auto-discover-url "http://<server-host>:9630/.well-known/openid-configuration" \
  --key "<client_id>" --secret "<client_secret>" \
  --scopes openid,profile,email
```

容器部署时，在宿主机用 `docker exec -u git <容器名> gitea admin auth add-oauth ...` 执行；以 root 运行 `gitea admin` 会被 `mustNotRunAsRoot` 拒绝。

`app.ini` 对应段：

```ini
[oauth2_client]
ENABLE_AUTO_REGISTRATION = true
USERNAME = preferred_username
REGISTER_EMAIL_CONFIRM = false
ACCOUNT_LINKING = disabled

[service]
DISABLE_REGISTRATION = true
ALLOW_ONLY_INTERNAL_REGISTRATION = false
```

回调地址固定为 `{GITEA_URL}/user/oauth2/{源名}/callback`，Server 据此计算 OIDC `redirect_uri` 白名单；App 内 WebView 的登录入口 `{GITEA_URL}/user/oauth2/{源名}` 也已在交接白名单内。

说明：

- 自动建号写 `login_name = sub`（= BeeCodeAI `users.id`），`username = preferred_username`；`sub` 不可变，是身份锚点。
- IdP 会话是 HMAC 签名 Cookie（HttpOnly / SameSite=Lax / 8 小时），不落库；用户停用后下一次校验即失效。
- 凭据变更后 Server 自动重建 provider，无需重启；签名密钥 SecretBox 加密持久化，`/oauth/jwks` 重启不变。
- Server 内存 adapter 重启会丢 in-flight 授权码，用户重新登录即可。

## 设备 Gitea 身份（自动配置）

无需客户手工在每台电脑上登录：设备 owner 在「我的 → Gitea」完成一次 Gitea 登录后，即可在电脑详情页「配置 Gitea 身份」一键完成本机配置。

RPC 合同（Server 只读 2 个配置键：Gitea 地址 + 服务令牌，不耦合 OIDC 键；鉴权两道门：Human/特权执行者 + 设备 owner/超管）：

```text
computer/giteaConfigure { computerId } → { username, configuredAt, teaInstalled, teaLoginConfigured, gitIdentityConfigured, warnings }
computer/giteaStatus    { computerId } → { configured, username?, teaInstalled, teaLoginConfigured, gitIdentityConfigured, warnings }
computer/giteaClear     { computerId } → { ok, tokenRevoked, deviceCleared, warnings }
daemon/gitea/configure  { giteaUrl, username, token, userName, userEmail } → { ok, configuredAt, teaInstalled, teaLoginConfigured, gitIdentityConfigured, warnings }
daemon/gitea/status     { giteaUrl?, userName?, userEmail? } → { configured, username?, teaInstalled, teaLoginConfigured, gitIdentityConfigured, warnings }
daemon/gitea/clear      { giteaUrl } → { ok, netrcCleared, teaLoginCleared, warnings }
```

### 本机写入

- `~/.netrc`（0600）：`machine <hostname>`（**不含端口**，libcurl 按 hostname 匹配）只替换该 host 的块，保留其它 machine；clone/push 直接复用。
- 全局 git 身份：`git config --global user.name/user.email` = 设备 owner 的 displayName/email。
- tea：先查 PATH；缺失时从同一 Server `GET /dl/<buildId>/metadata.json` 的 `tools[]` 按平台/架构取 tea 0.16.0，同源下载 + sha256 校验后原子落到产品 bin（Linux/macOS `~/.local/bin`、Windows `%USERPROFILE%\.local`，可执行）。然后用官方 `tea login add` 写入，**不调用 `tea login default`**，不改用户其它登录。

### 命名空间

`beecodeai-` 是产品保留命名空间：设备 login 名固定为 `beecodeai-<host>`（含端口，重装/换 owner 同名覆盖）。clear 会清除全部 `beecodeai-` 前缀 login；客户自己恰好同前缀的 login 也会被视为保留命名空间一并清除。adapter 选登录时优先 `beecodeai-` 前缀，其次 `default`。

### 状态与失败

- `teaInstalled` / `teaLoginConfigured` / `gitIdentityConfigured` 是独立事实；`configured` 只表示本机凭据在位、不代表可用。
- `gitIdentityConfigured` 与设备 owner 的 userName/userEmail 比较；owner 信息缺失、git 未装或两者不一致时为 false 并带 warning（不会「两边都空」静默为真）。
- configure 只有 netrc 写入失败会抛错；git / tea / tea 登录失败都进入 `warnings` 并各自带布尔，不整单失败。
- clear 分两阶段：先撤销 Gitea token（网络/鉴权/5xx 等失败是硬错，先不碰本机）；撤销后本机清理失败返回 200 + `deviceCleared: false`，可重试。

### 转手 / 删除

本期不在 `computer/delete` 或 owner 变更里自动调 Gitea（Gitea 不可达会阻塞删除）。请先执行「清除 Gitea 身份」再转手/删除；旧 token 也可由管理员在 Gitea 手动撤销。

### 错误码

| 场景 | code |
|---|---|
| Gitea 未配置 | `gitea_not_configured`(409) |
| 配置不完整（地址/服务令牌） | `gitea_config_incomplete`(400) |
| 服务令牌无权限 | `gitea_service_token_invalid`(401) |
| Gitea 不可达 | `gitea_unreachable`(503) |
| 设备 owner 无 Gitea 用户 | `gitea_user_not_found`(409) |
| 无权配置该电脑 | `PermissionDenied`(403) |
| 代建 token 失败 | `gitea_token_create_failed`(502) |
| 撤销 token 失败 | `gitea_token_revoke_failed`(502) |
| daemon 写入失败 | `gitea_daemon_configure_failed`(502) |


## 设备 Gitea 身份（自动配置）

无需客户手工在每台电脑上登录：设备 owner 在「我的 → Gitea」完成一次 Gitea 登录后，即可在电脑详情页「配置 Gitea 身份」一键完成本机配置。

RPC 合同（Server 只读 2 个配置键：Gitea 地址 + 服务令牌，不耦合 OIDC 键；鉴权两道门：Human/特权执行者 + 设备 owner/超管）：

```text
computer/giteaConfigure { computerId } → { username, configuredAt, teaInstalled, teaLoginConfigured, gitIdentityConfigured, warnings }
computer/giteaStatus    { computerId } → { configured, username?, teaInstalled, teaLoginConfigured, gitIdentityConfigured, warnings }
computer/giteaClear     { computerId } → { ok, tokenRevoked, deviceCleared, warnings }
daemon/gitea/configure  { giteaUrl, username, token, userName, userEmail } → { ok, configuredAt, teaInstalled, teaLoginConfigured, gitIdentityConfigured, warnings }
daemon/gitea/status     { giteaUrl?, userName?, userEmail? } → { configured, username?, teaInstalled, teaLoginConfigured, gitIdentityConfigured, warnings }
daemon/gitea/clear      { giteaUrl } → { ok, netrcCleared, teaLoginCleared, warnings }
```

### 本机写入

- `~/.netrc`（0600）：`machine <hostname>`（**不含端口**，libcurl 按 hostname 匹配）只替换该 host 的块，保留其它 machine；clone/push 直接复用。
- 全局 git 身份：`git config --global user.name/user.email` = 设备 owner 的 displayName/email。
- tea：先查 PATH；缺失时从同一 Server `GET /dl/<buildId>/metadata.json` 的 `tools[]` 按平台/架构取 tea 0.16.0，同源下载 + sha256 校验后原子落到产品 bin（Linux/macOS `~/.local/bin`、Windows `%USERPROFILE%\.local`，可执行）。然后用官方 `tea login add` 写入，**不调用 `tea login default`**，不改用户其它登录。

### 命名空间

`beecodeai-` 是产品保留命名空间：设备 login 名固定为 `beecodeai-<host>`（含端口，重装/换 owner 同名覆盖）。clear 会清除全部 `beecodeai-` 前缀 login；客户自己恰好同前缀的 login 也会被视为保留命名空间一并清除。adapter 选登录时优先 `beecodeai-` 前缀，其次 `default`。

### 状态与失败

- `teaInstalled` / `teaLoginConfigured` / `gitIdentityConfigured` 是独立事实；`configured` 只表示本机凭据在位、不代表可用。
- `gitIdentityConfigured` 与设备 owner 的 userName/userEmail 比较；owner 信息缺失、git 未装或两者不一致时为 false 并带 warning（不会「两边都空」静默为真）。
- configure 只有 netrc 写入失败会抛错；git / tea / tea 登录失败都进入 `warnings` 并各自带布尔，不整单失败。
- clear 分两阶段：先撤销 Gitea token（网络/鉴权/5xx 等失败是硬错，先不碰本机）；撤销后本机清理失败返回 200 + `deviceCleared: false`，可重试。

### 转手 / 删除

本期不在 `computer/delete` 或 owner 变更里自动调 Gitea（Gitea 不可达会阻塞删除）。请先执行「清除 Gitea 身份」再转手/删除；旧 token 也可由管理员在 Gitea 手动撤销。

### 错误码

| 场景 | code |
|---|---|
| Gitea 未配置 | `gitea_not_configured`(409) |
| 配置不完整（地址/服务令牌） | `gitea_config_incomplete`(400) |
| 服务令牌无权限 | `gitea_service_token_invalid`(401) |
| Gitea 不可达 | `gitea_unreachable`(503) |
| 设备 owner 无 Gitea 用户 | `gitea_user_not_found`(409) |
| 无权配置该电脑 | `PermissionDenied`(403) |
| 代建 token 失败 | `gitea_token_create_failed`(502) |
| 撤销 token 失败 | `gitea_token_revoke_failed`(502) |
| daemon 写入失败 | `gitea_daemon_configure_failed`(502) |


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

# 3) 跑 configure/status/clear：serverUrl 指向被测 Server，buildId 为被测制品 build
#    验收脚本须显式设置 process.env 或给 daemon 服务传 environment

# 4) 清理：删除临时目录，并确认宿主 ~/.netrc、tea login、全局 git 身份未被改动
rm -rf "$ACC"
```

注意：

- 只把工作目录设为临时 HOME 不够：`getLoginEnvironment` 读的是 **daemon 进程 env**，脚本必须显式设置 `process.env.HOME` 或给服务传 `environment`。
- 若误写宿主：恢复 `git config --global user.name/user.email`，删除误加的 `~/.netrc` machine 块与 `beecodeai-*` tea login；全局 git 身份原值可能不可还原，需从别处确认。
