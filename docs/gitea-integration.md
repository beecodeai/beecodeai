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
3. BeeCodeAI 读取 `$XDG_CONFIG_HOME/tea/config.yml`（默认 `~/.config/tea/config.yml`）的 `logins[]`，按 `new URL(login.url).host` 与 MR 链接的 host 精确匹配；多条命中时优先 `default: true`。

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
2. 在「系统管理 → Git 配置」填 Gitea 地址、服务令牌、登录源名（默认 `beecodeai`）、OIDC 客户端 ID / 密钥；保存后立即生效，无需重启 Server。Gitea 地址只填到域名和端口（不支持子路径）；服务令牌是 Gitea 管理员账号的访问令牌（建议 all scope），页面上的「连接测试」会用它请求 `GET /api/v1/version` 与 `GET /api/v1/user` 校验 `is_admin`。
3. 在 Gitea 配登录源（无 REST API，只能 CLI 或管理后台）：

```bash
gitea admin auth add-oauth \
  --name beecodeai \
  --provider openidConnect \
  --auto-discover-url "http://<server-host>:9630/.well-known/openid-configuration" \
  --key "<client_id>" --secret "<client_secret>" \
  --scopes openid,profile,email
```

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
