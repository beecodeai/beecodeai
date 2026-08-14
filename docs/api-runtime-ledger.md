# 公开 API 运行态台账

本台账由 ST-7 的机械 inventory 与源码逐行对账。状态只表示绑定证据能够证明的最高等级，不以模块推断未运行 method。

- 基线：`integration/task-472-p0-closure@f44b36479b9e97ca5e3890f350d0b98a0299e6c9`
- ST-7 验收报告：待 production 运行后填写文件名、SHA-256 与任务附件
- 状态：`production 真实通过` / `仅单元或 fake 通过` / `未验证` / `已知不通`

## Agent CLI

| ID | 源码/命令 | 状态 | 证据 |
|---|---|---|---|
| `cli:agent.ts:agent-create` | `agent create` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:agent.ts:agent-create","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:agent.ts:agent-get` | `agent get` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:agent.ts:agent-get","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:agent.ts:agent-list` | `agent list` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:agent.ts:agent-list","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:agent.ts:agent-update` | `agent update` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:agent.ts:agent-update","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:collection.ts:collection-create` | `collection create` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:collection.ts:collection-create","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:collection.ts:collection-get` | `collection get` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:collection.ts:collection-get","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:collection.ts:collection-list` | `collection list` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:collection.ts:collection-list","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:collection.ts:collection-update` | `collection update` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:collection.ts:collection-update","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:comment.ts:comment-create` | `comment create` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:comment.ts:comment-create","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:comment.ts:comment-list` | `comment list` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:comment.ts:comment-list","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:config.ts:config-get` | `config get` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:config.ts:config-get","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:config.ts:config-set-computer` | `config set-computer` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:config.ts:config-set-computer","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:credential.ts:credential-create` | `credential create` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:credential.ts:credential-create","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:credential.ts:credential-get` | `credential get` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:credential.ts:credential-get","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:credential.ts:credential-list` | `credential list` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:credential.ts:credential-list","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:credential.ts:credential-update` | `credential update` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:credential.ts:credential-update","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:daemon-resource.ts:daemon-resource` | `daemon resource` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:daemon-resource.ts:daemon-resource","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:daemon.ts:daemon-logs` | `daemon logs` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:daemon.ts:daemon-logs","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:daemon.ts:daemon-restart` | `daemon restart` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:daemon.ts:daemon-restart","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:daemon.ts:daemon-run` | `daemon run` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:daemon.ts:daemon-run","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:daemon.ts:daemon-service-file` | `daemon service-file` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:daemon.ts:daemon-service-file","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:daemon.ts:daemon-start` | `daemon start` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:daemon.ts:daemon-start","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:daemon.ts:daemon-status` | `daemon status` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:daemon.ts:daemon-status","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:daemon.ts:daemon-stop` | `daemon stop` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:daemon.ts:daemon-stop","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:daemon.ts:daemon-uninstall` | `daemon uninstall` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:daemon.ts:daemon-uninstall","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:heavy.ts:heavy-ls` | `heavy ls` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:heavy.ts:heavy-ls","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:heavy.ts:heavy-start` | `heavy start` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:heavy.ts:heavy-start","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:heavy.ts:heavy-stop` | `heavy stop` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:heavy.ts:heavy-stop","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:internal.ts:internal-guard` | `internal guard` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:internal.ts:internal-guard","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:memory.ts:memory-add` | `memory add` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:memory.ts:memory-add","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:memory.ts:memory-edit` | `memory edit` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:memory.ts:memory-edit","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:memory.ts:memory-forget` | `memory forget` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:memory.ts:memory-forget","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:memory.ts:memory-list` | `memory list` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:memory.ts:memory-list","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:memory.ts:memory-reinforce` | `memory reinforce` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:memory.ts:memory-reinforce","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:model-provider.ts:model-provider-create` | `model-provider create` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:model-provider.ts:model-provider-create","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:model-provider.ts:model-provider-get` | `model-provider get` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:model-provider.ts:model-provider-get","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:model-provider.ts:model-provider-list` | `model-provider list` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:model-provider.ts:model-provider-list","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:model-provider.ts:model-provider-update` | `model-provider update` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:model-provider.ts:model-provider-update","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:pr.ts:pr-merge` | `pr merge` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:pr.ts:pr-merge","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:pr.ts:pr-view` | `pr view` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:pr.ts:pr-view","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:repo.ts:repo-create` | `repo create` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:repo.ts:repo-create","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:repo.ts:repo-get` | `repo get` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:repo.ts:repo-get","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:repo.ts:repo-list` | `repo list` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:repo.ts:repo-list","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:repo.ts:repo-update` | `repo update` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:repo.ts:repo-update","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:runtime.ts:runtime-info` | `runtime info` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:runtime.ts:runtime-info","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:runtime.ts:runtime-list-models` | `runtime list-models` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:runtime.ts:runtime-list-models","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:session.ts:session-abandon` | `session abandon` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:session.ts:session-abandon","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:session.ts:session-cleanup` | `session cleanup` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:session.ts:session-cleanup","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:session.ts:session-close` | `session close` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:session.ts:session-close","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:session.ts:session-context-usage` | `session context-usage` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:session.ts:session-context-usage","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:session.ts:session-get` | `session get` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:session.ts:session-get","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:session.ts:session-git-status` | `session git-status` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:session.ts:session-git-status","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:session.ts:session-interrupt` | `session interrupt` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:session.ts:session-interrupt","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:session.ts:session-list` | `session list` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:session.ts:session-list","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:session.ts:session-messages` | `session messages` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:session.ts:session-messages","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:task.ts:task-auto-follow-up` | `task auto-follow-up` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:task.ts:task-auto-follow-up","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:task.ts:task-close` | `task close` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:task.ts:task-close","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:task.ts:task-copy` | `task copy` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:task.ts:task-copy","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:task.ts:task-create` | `task create` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:task.ts:task-create","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:task.ts:task-events` | `task events` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:task.ts:task-events","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:task.ts:task-get` | `task get` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:task.ts:task-get","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:task.ts:task-link` | `task link` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:task.ts:task-link","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:task.ts:task-list` | `task list` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:task.ts:task-list","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:task.ts:task-reopen` | `task reopen` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:task.ts:task-reopen","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:task.ts:task-trigger` | `task trigger` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:task.ts:task-trigger","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:task.ts:task-update` | `task update` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:task.ts:task-update","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:task.ts:task-update-agents` | `task update-agents` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:task.ts:task-update-agents","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:upload.ts:attachment-delete` | `attachment delete` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:upload.ts:attachment-delete","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:upload.ts:attachment-download` | `attachment download` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:upload.ts:attachment-download","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:upload.ts:attachment-get` | `attachment get` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:upload.ts:attachment-get","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:upload.ts:attachment-upload` | `attachment upload` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:upload.ts:attachment-upload","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->
| `cli:usage.ts:usage` | `usage` | 仅单元或 fake 通过 | daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production） |
<!-- api-ledger-row {"id":"cli:usage.ts:usage","status":"仅单元或 fake 通过","evidence":"daemon/tests/cli/endpoint-routing.integration.test.ts（compiled CLI + strict fake；不计 production）"} -->

## Webapp SDK

| ID | 源码/命令 | 状态 | 证据 |
|---|---|---|---|
| `webapp:agent.ts:copy` | `copy` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:agent.ts:copy","status":"未验证","evidence":"none"} -->
| `webapp:agent.ts:create` | `create` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:agent.ts:create","status":"未验证","evidence":"none"} -->
| `webapp:agent.ts:delete` | `delete` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:agent.ts:delete","status":"未验证","evidence":"none"} -->
| `webapp:agent.ts:list` | `list` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:agent.ts:list","status":"未验证","evidence":"none"} -->
| `webapp:agent.ts:selfTest` | `selfTest` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:agent.ts:selfTest","status":"未验证","evidence":"none"} -->
| `webapp:agent.ts:update` | `update` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:agent.ts:update","status":"未验证","evidence":"none"} -->
| `webapp:attachment.ts:downloadUrl` | `downloadUrl` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:attachment.ts:downloadUrl","status":"未验证","evidence":"none"} -->
| `webapp:attachment.ts:get` | `get` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:attachment.ts:get","status":"未验证","evidence":"none"} -->
| `webapp:attachment.ts:parseAttachmentRef` | `parseAttachmentRef` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:attachment.ts:parseAttachmentRef","status":"未验证","evidence":"none"} -->
| `webapp:attachment.ts:read` | `read` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:attachment.ts:read","status":"未验证","evidence":"none"} -->
| `webapp:attachment.ts:upload` | `upload` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:attachment.ts:upload","status":"未验证","evidence":"none"} -->
| `webapp:collection.ts:create` | `create` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:collection.ts:create","status":"未验证","evidence":"none"} -->
| `webapp:collection.ts:delete` | `delete` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:collection.ts:delete","status":"未验证","evidence":"none"} -->
| `webapp:collection.ts:get` | `get` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:collection.ts:get","status":"未验证","evidence":"none"} -->
| `webapp:collection.ts:list` | `list` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:collection.ts:list","status":"未验证","evidence":"none"} -->
| `webapp:collection.ts:update` | `update` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:collection.ts:update","status":"未验证","evidence":"none"} -->
| `webapp:comment.ts:create` | `create` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:comment.ts:create","status":"未验证","evidence":"none"} -->
| `webapp:comment.ts:list` | `list` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:comment.ts:list","status":"未验证","evidence":"none"} -->
| `webapp:computer.ts:create` | `create` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:computer.ts:create","status":"未验证","evidence":"none"} -->
| `webapp:computer.ts:delete` | `delete` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:computer.ts:delete","status":"未验证","evidence":"none"} -->
| `webapp:computer.ts:get` | `get` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:computer.ts:get","status":"未验证","evidence":"none"} -->
| `webapp:computer.ts:list` | `list` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:computer.ts:list","status":"未验证","evidence":"none"} -->
| `webapp:computer.ts:rename` | `rename` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:computer.ts:rename","status":"未验证","evidence":"none"} -->
| `webapp:computer.ts:resource` | `resource` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:computer.ts:resource","status":"未验证","evidence":"none"} -->
| `webapp:computer.ts:runtimeInfo` | `runtimeInfo` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:computer.ts:runtimeInfo","status":"未验证","evidence":"none"} -->
| `webapp:computer.ts:status` | `status` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:computer.ts:status","status":"未验证","evidence":"none"} -->
| `webapp:credential.ts:create` | `create` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:credential.ts:create","status":"未验证","evidence":"none"} -->
| `webapp:credential.ts:delete` | `delete` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:credential.ts:delete","status":"未验证","evidence":"none"} -->
| `webapp:credential.ts:get` | `get` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:credential.ts:get","status":"未验证","evidence":"none"} -->
| `webapp:credential.ts:list` | `list` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:credential.ts:list","status":"未验证","evidence":"none"} -->
| `webapp:credential.ts:update` | `update` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:credential.ts:update","status":"未验证","evidence":"none"} -->
| `webapp:memory.ts:add` | `add` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:memory.ts:add","status":"未验证","evidence":"none"} -->
| `webapp:memory.ts:edit` | `edit` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:memory.ts:edit","status":"未验证","evidence":"none"} -->
| `webapp:memory.ts:forget` | `forget` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:memory.ts:forget","status":"未验证","evidence":"none"} -->
| `webapp:memory.ts:list` | `list` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:memory.ts:list","status":"未验证","evidence":"none"} -->
| `webapp:memory.ts:purge` | `purge` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:memory.ts:purge","status":"未验证","evidence":"none"} -->
| `webapp:memory.ts:restore` | `restore` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:memory.ts:restore","status":"未验证","evidence":"none"} -->
| `webapp:provider.ts:create` | `create` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:provider.ts:create","status":"未验证","evidence":"none"} -->
| `webapp:provider.ts:delete` | `delete` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:provider.ts:delete","status":"未验证","evidence":"none"} -->
| `webapp:provider.ts:get` | `get` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:provider.ts:get","status":"未验证","evidence":"none"} -->
| `webapp:provider.ts:list` | `list` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:provider.ts:list","status":"未验证","evidence":"none"} -->
| `webapp:provider.ts:selfTest` | `selfTest` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:provider.ts:selfTest","status":"未验证","evidence":"none"} -->
| `webapp:provider.ts:update` | `update` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:provider.ts:update","status":"未验证","evidence":"none"} -->
| `webapp:pull-request.ts:merge` | `merge` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:pull-request.ts:merge","status":"未验证","evidence":"none"} -->
| `webapp:pull-request.ts:view` | `view` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:pull-request.ts:view","status":"未验证","evidence":"none"} -->
| `webapp:repo.ts:create` | `create` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:repo.ts:create","status":"未验证","evidence":"none"} -->
| `webapp:repo.ts:delete` | `delete` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:repo.ts:delete","status":"未验证","evidence":"none"} -->
| `webapp:repo.ts:get` | `get` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:repo.ts:get","status":"未验证","evidence":"none"} -->
| `webapp:repo.ts:list` | `list` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:repo.ts:list","status":"未验证","evidence":"none"} -->
| `webapp:repo.ts:update` | `update` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:repo.ts:update","status":"未验证","evidence":"none"} -->
| `webapp:runtime.ts:listModels` | `listModels` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:runtime.ts:listModels","status":"未验证","evidence":"none"} -->
| `webapp:server.ts:health` | `health` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:server.ts:health","status":"未验证","evidence":"none"} -->
| `webapp:session.ts:abandon` | `abandon` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:session.ts:abandon","status":"未验证","evidence":"none"} -->
| `webapp:session.ts:close` | `close` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:session.ts:close","status":"未验证","evidence":"none"} -->
| `webapp:session.ts:get` | `get` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:session.ts:get","status":"未验证","evidence":"none"} -->
| `webapp:session.ts:getContextUsage` | `getContextUsage` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:session.ts:getContextUsage","status":"未验证","evidence":"none"} -->
| `webapp:session.ts:gitStatus` | `gitStatus` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:session.ts:gitStatus","status":"未验证","evidence":"none"} -->
| `webapp:session.ts:interrupt` | `interrupt` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:session.ts:interrupt","status":"未验证","evidence":"none"} -->
| `webapp:session.ts:list` | `list` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:session.ts:list","status":"未验证","evidence":"none"} -->
| `webapp:task.ts:close` | `close` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:task.ts:close","status":"未验证","evidence":"none"} -->
| `webapp:task.ts:copy` | `copy` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:task.ts:copy","status":"未验证","evidence":"none"} -->
| `webapp:task.ts:create` | `create` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:task.ts:create","status":"未验证","evidence":"none"} -->
| `webapp:task.ts:get` | `get` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:task.ts:get","status":"未验证","evidence":"none"} -->
| `webapp:task.ts:getEvents` | `getEvents` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:task.ts:getEvents","status":"未验证","evidence":"none"} -->
| `webapp:task.ts:list` | `list` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:task.ts:list","status":"未验证","evidence":"none"} -->
| `webapp:task.ts:reopen` | `reopen` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:task.ts:reopen","status":"未验证","evidence":"none"} -->
| `webapp:task.ts:trigger` | `trigger` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:task.ts:trigger","status":"未验证","evidence":"none"} -->
| `webapp:task.ts:update` | `update` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:task.ts:update","status":"未验证","evidence":"none"} -->
| `webapp:task.ts:updateAgents` | `updateAgents` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:task.ts:updateAgents","status":"未验证","evidence":"none"} -->
| `webapp:task.ts:updateAutoFollowUp` | `updateAutoFollowUp` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:task.ts:updateAutoFollowUp","status":"未验证","evidence":"none"} -->
| `webapp:usage.ts:generate` | `generate` | 未验证 | none |
<!-- api-ledger-row {"id":"webapp:usage.ts:generate","status":"未验证","evidence":"none"} -->

## Server methods

| ID | 源码/命令 | 状态 | 证据 |
|---|---|---|---|
| `server:agent/copy` | `agent/copy` | 未验证 | none |
<!-- api-ledger-row {"id":"server:agent/copy","status":"未验证","evidence":"none"} -->
| `server:agent/create` | `agent/create` | 未验证 | none |
<!-- api-ledger-row {"id":"server:agent/create","status":"未验证","evidence":"none"} -->
| `server:agent/delete` | `agent/delete` | 未验证 | none |
<!-- api-ledger-row {"id":"server:agent/delete","status":"未验证","evidence":"none"} -->
| `server:agent/get` | `agent/get` | 未验证 | none |
<!-- api-ledger-row {"id":"server:agent/get","status":"未验证","evidence":"none"} -->
| `server:agent/list` | `agent/list` | 未验证 | none |
<!-- api-ledger-row {"id":"server:agent/list","status":"未验证","evidence":"none"} -->
| `server:agent/selfTest` | `agent/selfTest` | 未验证 | none |
<!-- api-ledger-row {"id":"server:agent/selfTest","status":"未验证","evidence":"none"} -->
| `server:agent/update` | `agent/update` | 未验证 | none |
<!-- api-ledger-row {"id":"server:agent/update","status":"未验证","evidence":"none"} -->
| `server:attachment/delete` | `attachment/delete` | 未验证 | none |
<!-- api-ledger-row {"id":"server:attachment/delete","status":"未验证","evidence":"none"} -->
| `server:attachment/get` | `attachment/get` | 未验证 | none |
<!-- api-ledger-row {"id":"server:attachment/get","status":"未验证","evidence":"none"} -->
| `server:attachment/upload` | `attachment/upload` | 未验证 | none |
<!-- api-ledger-row {"id":"server:attachment/upload","status":"未验证","evidence":"none"} -->
| `server:collection/create` | `collection/create` | 未验证 | none |
<!-- api-ledger-row {"id":"server:collection/create","status":"未验证","evidence":"none"} -->
| `server:collection/delete` | `collection/delete` | 未验证 | none |
<!-- api-ledger-row {"id":"server:collection/delete","status":"未验证","evidence":"none"} -->
| `server:collection/get` | `collection/get` | 未验证 | none |
<!-- api-ledger-row {"id":"server:collection/get","status":"未验证","evidence":"none"} -->
| `server:collection/list` | `collection/list` | 未验证 | none |
<!-- api-ledger-row {"id":"server:collection/list","status":"未验证","evidence":"none"} -->
| `server:collection/update` | `collection/update` | 未验证 | none |
<!-- api-ledger-row {"id":"server:collection/update","status":"未验证","evidence":"none"} -->
| `server:comment/create` | `comment/create` | 未验证 | none |
<!-- api-ledger-row {"id":"server:comment/create","status":"未验证","evidence":"none"} -->
| `server:comment/list` | `comment/list` | 未验证 | none |
<!-- api-ledger-row {"id":"server:comment/list","status":"未验证","evidence":"none"} -->
| `server:computer/create` | `computer/create` | 未验证 | none |
<!-- api-ledger-row {"id":"server:computer/create","status":"未验证","evidence":"none"} -->
| `server:computer/delete` | `computer/delete` | 未验证 | none |
<!-- api-ledger-row {"id":"server:computer/delete","status":"未验证","evidence":"none"} -->
| `server:computer/get` | `computer/get` | 未验证 | none |
<!-- api-ledger-row {"id":"server:computer/get","status":"未验证","evidence":"none"} -->
| `server:computer/installCommand` | `computer/installCommand` | 未验证 | none |
<!-- api-ledger-row {"id":"server:computer/installCommand","status":"未验证","evidence":"none"} -->
| `server:computer/list` | `computer/list` | 未验证 | none |
<!-- api-ledger-row {"id":"server:computer/list","status":"未验证","evidence":"none"} -->
| `server:computer/rename` | `computer/rename` | 未验证 | none |
<!-- api-ledger-row {"id":"server:computer/rename","status":"未验证","evidence":"none"} -->
| `server:computer/resource` | `computer/resource` | 未验证 | none |
<!-- api-ledger-row {"id":"server:computer/resource","status":"未验证","evidence":"none"} -->
| `server:computer/runtimeInfo` | `computer/runtimeInfo` | 未验证 | none |
<!-- api-ledger-row {"id":"server:computer/runtimeInfo","status":"未验证","evidence":"none"} -->
| `server:computer/status` | `computer/status` | 未验证 | none |
<!-- api-ledger-row {"id":"server:computer/status","status":"未验证","evidence":"none"} -->
| `server:credential/create` | `credential/create` | 未验证 | none |
<!-- api-ledger-row {"id":"server:credential/create","status":"未验证","evidence":"none"} -->
| `server:credential/delete` | `credential/delete` | 未验证 | none |
<!-- api-ledger-row {"id":"server:credential/delete","status":"未验证","evidence":"none"} -->
| `server:credential/get` | `credential/get` | 未验证 | none |
<!-- api-ledger-row {"id":"server:credential/get","status":"未验证","evidence":"none"} -->
| `server:credential/list` | `credential/list` | 未验证 | none |
<!-- api-ledger-row {"id":"server:credential/list","status":"未验证","evidence":"none"} -->
| `server:credential/update` | `credential/update` | 未验证 | none |
<!-- api-ledger-row {"id":"server:credential/update","status":"未验证","evidence":"none"} -->
| `server:daemon/attachment/upload` | `daemon/attachment/upload` | 未验证 | none |
<!-- api-ledger-row {"id":"server:daemon/attachment/upload","status":"未验证","evidence":"none"} -->
| `server:daemon/computer/register` | `daemon/computer/register` | 未验证 | none |
<!-- api-ledger-row {"id":"server:daemon/computer/register","status":"未验证","evidence":"none"} -->
| `server:daemon/credential/materialize` | `daemon/credential/materialize` | 未验证 | none |
<!-- api-ledger-row {"id":"server:daemon/credential/materialize","status":"未验证","evidence":"none"} -->
| `server:daemon/executionContext/get` | `daemon/executionContext/get` | 未验证 | none |
<!-- api-ledger-row {"id":"server:daemon/executionContext/get","status":"未验证","evidence":"none"} -->
| `server:daemon/provider/materialize` | `daemon/provider/materialize` | 未验证 | none |
<!-- api-ledger-row {"id":"server:daemon/provider/materialize","status":"未验证","evidence":"none"} -->
| `server:daemon/session/statusChanged` | `daemon/session/statusChanged` | 未验证 | none |
<!-- api-ledger-row {"id":"server:daemon/session/statusChanged","status":"未验证","evidence":"none"} -->
| `server:daemon/session/taskEventsCatchUp` | `daemon/session/taskEventsCatchUp` | 未验证 | none |
<!-- api-ledger-row {"id":"server:daemon/session/taskEventsCatchUp","status":"未验证","evidence":"none"} -->
| `server:memory/add` | `memory/add` | 未验证 | none |
<!-- api-ledger-row {"id":"server:memory/add","status":"未验证","evidence":"none"} -->
| `server:memory/edit` | `memory/edit` | 未验证 | none |
<!-- api-ledger-row {"id":"server:memory/edit","status":"未验证","evidence":"none"} -->
| `server:memory/forget` | `memory/forget` | 未验证 | none |
<!-- api-ledger-row {"id":"server:memory/forget","status":"未验证","evidence":"none"} -->
| `server:memory/list` | `memory/list` | 未验证 | none |
<!-- api-ledger-row {"id":"server:memory/list","status":"未验证","evidence":"none"} -->
| `server:memory/purge` | `memory/purge` | 未验证 | none |
<!-- api-ledger-row {"id":"server:memory/purge","status":"未验证","evidence":"none"} -->
| `server:memory/reinforce` | `memory/reinforce` | 未验证 | none |
<!-- api-ledger-row {"id":"server:memory/reinforce","status":"未验证","evidence":"none"} -->
| `server:memory/restore` | `memory/restore` | 未验证 | none |
<!-- api-ledger-row {"id":"server:memory/restore","status":"未验证","evidence":"none"} -->
| `server:modelProvider/create` | `modelProvider/create` | 未验证 | none |
<!-- api-ledger-row {"id":"server:modelProvider/create","status":"未验证","evidence":"none"} -->
| `server:modelProvider/delete` | `modelProvider/delete` | 未验证 | none |
<!-- api-ledger-row {"id":"server:modelProvider/delete","status":"未验证","evidence":"none"} -->
| `server:modelProvider/get` | `modelProvider/get` | 未验证 | none |
<!-- api-ledger-row {"id":"server:modelProvider/get","status":"未验证","evidence":"none"} -->
| `server:modelProvider/list` | `modelProvider/list` | 未验证 | none |
<!-- api-ledger-row {"id":"server:modelProvider/list","status":"未验证","evidence":"none"} -->
| `server:modelProvider/selfTest` | `modelProvider/selfTest` | 未验证 | none |
<!-- api-ledger-row {"id":"server:modelProvider/selfTest","status":"未验证","evidence":"none"} -->
| `server:modelProvider/update` | `modelProvider/update` | 未验证 | none |
<!-- api-ledger-row {"id":"server:modelProvider/update","status":"未验证","evidence":"none"} -->
| `server:pullRequest/merge` | `pullRequest/merge` | 未验证 | none |
<!-- api-ledger-row {"id":"server:pullRequest/merge","status":"未验证","evidence":"none"} -->
| `server:pullRequest/view` | `pullRequest/view` | 未验证 | none |
<!-- api-ledger-row {"id":"server:pullRequest/view","status":"未验证","evidence":"none"} -->
| `server:repo/create` | `repo/create` | 未验证 | none |
<!-- api-ledger-row {"id":"server:repo/create","status":"未验证","evidence":"none"} -->
| `server:repo/delete` | `repo/delete` | 未验证 | none |
<!-- api-ledger-row {"id":"server:repo/delete","status":"未验证","evidence":"none"} -->
| `server:repo/get` | `repo/get` | 未验证 | none |
<!-- api-ledger-row {"id":"server:repo/get","status":"未验证","evidence":"none"} -->
| `server:repo/list` | `repo/list` | 未验证 | none |
<!-- api-ledger-row {"id":"server:repo/list","status":"未验证","evidence":"none"} -->
| `server:repo/update` | `repo/update` | 未验证 | none |
<!-- api-ledger-row {"id":"server:repo/update","status":"未验证","evidence":"none"} -->
| `server:runtime/listModels` | `runtime/listModels` | 未验证 | none |
<!-- api-ledger-row {"id":"server:runtime/listModels","status":"未验证","evidence":"none"} -->
| `server:server/health` | `server/health` | 未验证 | none |
<!-- api-ledger-row {"id":"server:server/health","status":"未验证","evidence":"none"} -->
| `server:session/abandon` | `session/abandon` | 未验证 | none |
<!-- api-ledger-row {"id":"server:session/abandon","status":"未验证","evidence":"none"} -->
| `server:session/close` | `session/close` | 未验证 | none |
<!-- api-ledger-row {"id":"server:session/close","status":"未验证","evidence":"none"} -->
| `server:session/contextUsage` | `session/contextUsage` | 未验证 | none |
<!-- api-ledger-row {"id":"server:session/contextUsage","status":"未验证","evidence":"none"} -->
| `server:session/get` | `session/get` | 未验证 | none |
<!-- api-ledger-row {"id":"server:session/get","status":"未验证","evidence":"none"} -->
| `server:session/gitStatus` | `session/gitStatus` | 未验证 | none |
<!-- api-ledger-row {"id":"server:session/gitStatus","status":"未验证","evidence":"none"} -->
| `server:session/interrupt` | `session/interrupt` | 未验证 | none |
<!-- api-ledger-row {"id":"server:session/interrupt","status":"未验证","evidence":"none"} -->
| `server:session/list` | `session/list` | 未验证 | none |
<!-- api-ledger-row {"id":"server:session/list","status":"未验证","evidence":"none"} -->
| `server:task/close` | `task/close` | 未验证 | none |
<!-- api-ledger-row {"id":"server:task/close","status":"未验证","evidence":"none"} -->
| `server:task/copy` | `task/copy` | 未验证 | none |
<!-- api-ledger-row {"id":"server:task/copy","status":"未验证","evidence":"none"} -->
| `server:task/create` | `task/create` | 未验证 | none |
<!-- api-ledger-row {"id":"server:task/create","status":"未验证","evidence":"none"} -->
| `server:task/get` | `task/get` | 未验证 | none |
<!-- api-ledger-row {"id":"server:task/get","status":"未验证","evidence":"none"} -->
| `server:task/getEvents` | `task/getEvents` | 未验证 | none |
<!-- api-ledger-row {"id":"server:task/getEvents","status":"未验证","evidence":"none"} -->
| `server:task/link` | `task/link` | 未验证 | none |
<!-- api-ledger-row {"id":"server:task/link","status":"未验证","evidence":"none"} -->
| `server:task/list` | `task/list` | 未验证 | none |
<!-- api-ledger-row {"id":"server:task/list","status":"未验证","evidence":"none"} -->
| `server:task/reopen` | `task/reopen` | 未验证 | none |
<!-- api-ledger-row {"id":"server:task/reopen","status":"未验证","evidence":"none"} -->
| `server:task/setAutoFollowUp` | `task/setAutoFollowUp` | 未验证 | none |
<!-- api-ledger-row {"id":"server:task/setAutoFollowUp","status":"未验证","evidence":"none"} -->
| `server:task/trigger` | `task/trigger` | 未验证 | none |
<!-- api-ledger-row {"id":"server:task/trigger","status":"未验证","evidence":"none"} -->
| `server:task/update` | `task/update` | 未验证 | none |
<!-- api-ledger-row {"id":"server:task/update","status":"未验证","evidence":"none"} -->
| `server:task/updateAgents` | `task/updateAgents` | 未验证 | none |
<!-- api-ledger-row {"id":"server:task/updateAgents","status":"未验证","evidence":"none"} -->
| `server:usage/generate` | `usage/generate` | 未验证 | none |
<!-- api-ledger-row {"id":"server:usage/generate","status":"未验证","evidence":"none"} -->

## Daemon router

| ID | 源码/命令 | 状态 | 证据 |
|---|---|---|---|
| `daemon:computer/health` | `daemon/computer/health` | 未验证 | none |
<!-- api-ledger-row {"id":"daemon:computer/health","status":"未验证","evidence":"none"} -->
| `daemon:heavy/list` | `daemon/heavy/list` | 未验证 | none |
<!-- api-ledger-row {"id":"daemon:heavy/list","status":"未验证","evidence":"none"} -->
| `daemon:heavy/start` | `daemon/heavy/start` | 未验证 | none |
<!-- api-ledger-row {"id":"daemon:heavy/start","status":"未验证","evidence":"none"} -->
| `daemon:heavy/stop` | `daemon/heavy/stop` | 未验证 | none |
<!-- api-ledger-row {"id":"daemon:heavy/stop","status":"未验证","evidence":"none"} -->
| `daemon:pullRequest/merge` | `daemon/pullRequest/merge` | 未验证 | none |
<!-- api-ledger-row {"id":"daemon:pullRequest/merge","status":"未验证","evidence":"none"} -->
| `daemon:pullRequest/view` | `daemon/pullRequest/view` | 未验证 | none |
<!-- api-ledger-row {"id":"daemon:pullRequest/view","status":"未验证","evidence":"none"} -->
| `daemon:runtime/models` | `daemon/runtime/models` | 未验证 | none |
<!-- api-ledger-row {"id":"daemon:runtime/models","status":"未验证","evidence":"none"} -->
| `daemon:runtime/resource` | `daemon/runtime/resource` | 未验证 | none |
<!-- api-ledger-row {"id":"daemon:runtime/resource","status":"未验证","evidence":"none"} -->
| `daemon:runtime/runtimeInfo` | `daemon/runtime/runtimeInfo` | 未验证 | none |
<!-- api-ledger-row {"id":"daemon:runtime/runtimeInfo","status":"未验证","evidence":"none"} -->
| `daemon:runtime/usage` | `daemon/runtime/usage` | 未验证 | none |
<!-- api-ledger-row {"id":"daemon:runtime/usage","status":"未验证","evidence":"none"} -->
| `daemon:runtimeWorker/attach` | `runtimeWorker/attach` | 未验证 | none |
<!-- api-ledger-row {"id":"daemon:runtimeWorker/attach","status":"未验证","evidence":"none"} -->
| `daemon:runtimeWorker/bootstrap` | `runtimeWorker/bootstrap` | 未验证 | none |
<!-- api-ledger-row {"id":"daemon:runtimeWorker/bootstrap","status":"未验证","evidence":"none"} -->
| `daemon:runtimeWorker/messageCommitted` | `runtimeWorker/messageCommitted` | 未验证 | none |
<!-- api-ledger-row {"id":"daemon:runtimeWorker/messageCommitted","status":"未验证","evidence":"none"} -->
| `daemon:runtimeWorker/startupResult` | `runtimeWorker/startupResult` | 未验证 | none |
<!-- api-ledger-row {"id":"daemon:runtimeWorker/startupResult","status":"未验证","evidence":"none"} -->
| `daemon:session/abandon` | `daemon/session/abandon` | 未验证 | none |
<!-- api-ledger-row {"id":"daemon:session/abandon","status":"未验证","evidence":"none"} -->
| `daemon:session/cleanup` | `daemon/session/cleanup` | 未验证 | none |
<!-- api-ledger-row {"id":"daemon:session/cleanup","status":"未验证","evidence":"none"} -->
| `daemon:session/close` | `daemon/session/close` | 未验证 | none |
<!-- api-ledger-row {"id":"daemon:session/close","status":"未验证","evidence":"none"} -->
| `daemon:session/contextUsage` | `daemon/session/contextUsage` | 未验证 | none |
<!-- api-ledger-row {"id":"daemon:session/contextUsage","status":"未验证","evidence":"none"} -->
| `daemon:session/ensure` | `daemon/session/ensure` | 未验证 | none |
<!-- api-ledger-row {"id":"daemon:session/ensure","status":"未验证","evidence":"none"} -->
| `daemon:session/eventsAvailable` | `daemon/session/eventsAvailable` | 未验证 | none |
<!-- api-ledger-row {"id":"daemon:session/eventsAvailable","status":"未验证","evidence":"none"} -->
| `daemon:session/gitStatus` | `daemon/session/gitStatus` | 未验证 | none |
<!-- api-ledger-row {"id":"daemon:session/gitStatus","status":"未验证","evidence":"none"} -->
| `daemon:session/interrupt` | `daemon/session/interrupt` | 未验证 | none |
<!-- api-ledger-row {"id":"daemon:session/interrupt","status":"未验证","evidence":"none"} -->
| `daemon:session/messages` | `daemon/session/messages` | 未验证 | none |
<!-- api-ledger-row {"id":"daemon:session/messages","status":"未验证","evidence":"none"} -->
| `daemon:session/messagesStream` | `daemon/session/messagesStream` | 未验证 | none |
<!-- api-ledger-row {"id":"daemon:session/messagesStream","status":"未验证","evidence":"none"} -->
| `daemon:session/status` | `daemon/session/status` | 未验证 | none |
<!-- api-ledger-row {"id":"daemon:session/status","status":"未验证","evidence":"none"} -->
| `daemon:session/stop` | `daemon/session/stop` | 未验证 | none |
<!-- api-ledger-row {"id":"daemon:session/stop","status":"未验证","evidence":"none"} -->

