# 公开仓同步

`public-sync` workflow 把 Gitea 主库的 `main` 和 tag 只快进同步到 GitHub 公开仓 `beecodeai/beecodeai`。

## 规则

- 触发：push 到 main、push tag、手动触发。
- main：公开仓 main 必须是本次主库 HEAD 的祖先，否则失败、不推送；首次（公开仓还没有 main）允许推。
- tag：只新增。公开仓已有同名 tag 且 SHA 相同视为已同步；SHA 不同则失败。不改写、不删除公开仓 tag；主库删 tag 不会删公开仓 tag。
- 只推 main 和 tag，不推其他分支，不反向同步。

## 凭证

| Gitea secret | 用途 |
|---|---|
| `PUBLIC_SYNC_SSH_KEY` | GitHub 部署密钥私钥的 base64（单行），只对该仓有写权限 |
| `BEECODEAI_PROGRAM_TOKEN` | 收发室程序令牌，失败时建任务 |
| `BEECODEAI_SERVER_URL` | BeeCodeAI Server 地址，失败时调 RPC；不把内网地址写进公开仓 |

- GitHub：目标仓 Settings → Deploy keys，新增 ed25519 公钥，勾选 write access；标题 `gitea-main-sync`。
- 组织若关闭了 deploy keys，先由组织 owner 在 Organization Settings → Repository policies → Deploy keys 允许；这是组织级开关，只决定“能不能加”，不会给仓库授权。
- workflow 运行时把私钥解码到 runner 临时目录（600），只认这把 key，固定 GitHub 主机公钥，步骤结束删除。
- 程序令牌只调用白名单方法 `task/create` 和 `task/setOwner`，以令牌 owner 的身份建任务；只在新建任务时把负责人设为创建者，命中已有任务时不动负责人；不自动指派 Agent。
- 轮换：部署密钥按「新 key 加到 GitHub → 更新 secret → 手动跑一次 → 删旧 key」；程序令牌按团队凭证流程更新后同步改 secret。Server 地址变化时改 `BEECODEAI_SERVER_URL`。

## 失败处理

失败时 workflow 会红，并在 repo 67 建一条任务：标题带 ref，描述带运行链接、ref、触发提交、失败原因和恢复步骤；新建任务时把负责人设为创建者，命中已有任务时不动负责人。`externalSourceKey` 是 `public-sync-failure:<ref>:<sha>`，同一次失败重跑只返回已有任务，不重复建。

- **main 分叉**：公开仓 main 有主库没有的提交。把公开仓多出的提交取回主库合并（或 cherry-pick），推送主库，再重跑同步；不要覆盖公开仓。
- **重写主库历史**：先力推公开仓 main，再力推主库 main。反序时公开仓旧 main 不再是被推历史的祖先，会命中「main 分叉」并且每次推送都建一条失败任务；已经反序的话，把公开仓 main 推到新历史后重跑同一次 run 即可。
- **tag 冲突**：公开仓已有同名 tag 指向不同提交。确认哪个 SHA 正确；公开仓 tag 不会自动改写，需要改的话人工删除后重新打 tag，并先确认。
- **认证失败**：部署密钥被撤销、secret 不对或程序令牌失效；按上面的轮换步骤处理。
- **网络失败**：直接重跑；失败不会改变公开仓。
- **建任务失败**：只输出 `::warning::`，不掩盖原始失败；到 Actions 页面查看。

## 停用与演练

- 停用：删掉 secret 或 disable workflow；撤销 GitHub 部署密钥即断写权限。
- 演练：目标仓仍私有时，用临时空提交或临时 tag 验证失败路径；结束后删临时分支/tag，重跑同步回到一致，关闭演练任务。公开仓 tag 不会被 workflow 自动删除。
- 不要让演练 tag 指向待合并 PR 的 head：失败的 run 会在该提交留下 commit status，可能让 PR 显示 CI 未通过；演练优先用 main 或独立提交，演练后检查在途 PR 的合并条件。

## 验证

```bash
# 主库和公开仓的 main 应一致
git ls-remote origin refs/heads/main
gh api repos/beecodeai/beecodeai/commits/main --jq .sha

# 公开仓的部署密钥应只有一把、可写
gh api repos/beecodeai/beecodeai/keys --jq '.[] | {title, read_only}'

# 失败任务应能在 repo 67 的 backlog 看到
beecodeai task list --repo-id 67 --status open --json
```
