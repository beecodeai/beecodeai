# Workdir Cache 配置契约

Workdir Cache 是本机的 workdir 加速层：仓库声明哪些准备命令可以生成可复用目录，daemon 在新 task workdir 创建时优先从 cache 复制这些目录。默认启用，可通过 `BEECODEAI_WORKDIR_CACHE_ENABLED=0|false|off|no` 关闭；该开关不改变 `BEECODEAI_ENV` 的数据目录语义。生产迁移处理见 [Workdir Cache 生产迁移说明](./workdir-cache-migration.md)。

## Repo 对象配置来源

`Repo` 可以直接在数据库字段 `workdir_cache_json` 中保存完整配置原文。字段为 `NULL` 时读取仓库内 `.beecodeai/workdir-cache.json`；字段为字符串时只解析并使用该字符串，不与仓库文件合并。`Repo.init_sh` 对 `.beecodeai/init.sh` 采用相同的独立来源规则。两个字段可分别选择来源。

`allow_init_script` 是两类受信任 setup 命令的统一执行开关；关闭时即使 Repo 字段或仓库文件存在，也不会执行 init/cache。Repo 配置更新只影响后续新 workdir，不重跑已有 session。Repo API 的 list 只返回来源状态，详情接口才返回正文。

它不是跨机器构建缓存，也不隔离用户环境。daemon 只缓存仓库显式声明的输入与输出；未声明的用户全局配置、环境变量和工具链状态按“本机稳定、受信任前提”处理。

## v1 schema 示例

```json
{
  "version": 1,
  "entries": [
    {
      "id": "daemon-node",
      "cwd": "daemon",
      "command": "npm ci",
      "inputs": ["package.json", "package-lock.json", ".npmrc"],
      "inputCommands": ["node --version", "npm --version"],
      "outputs": ["node_modules"]
    }
  ]
}
```

字段说明：

| 字段 | 必填 | 含义 |
|---|---:|---|
| `version` | 是 | 当前只能为 `1`。 |
| `entries` | 是 | 一个或多个可独立缓存的准备项。 |
| `id` | 是 | entry 的稳定标识，只允许安全 slug；同一配置内唯一。 |
| `cwd` | 是 | 相对仓库根的工作目录。`command` 和 `inputCommands` 都在这里执行。 |
| `command` | 是 | 生成 `outputs` 的受信任 Bash 命令。 |
| `inputs` | 是 | 相对 `cwd` 的显式文件输入。文件内容会参与复用判断。 |
| `inputCommands` | 否 | 显式动态输入命令。命令原文和 stdout 原始字节会参与复用判断。缺省为 `[]`。 |
| `outputs` | 是 | 相对 `cwd` 的输出目录。成功构建后这些目录会被复制到新 workdir。 |

路径字段拒绝绝对路径、`..`、`.` 和 glob；首版只支持精确路径。

## `inputs`

`inputs` 用于声明仓库内会影响 `outputs` 的文件。只要任一文件内容变化，daemon 就会重建对应 entry。

Node 依赖常见输入：

```json
"inputs": ["package.json", "package-lock.json", ".npmrc"]
```

Python 依赖常见输入：

```json
"inputs": ["pyproject.toml", "uv.lock"]
```

如果安装脚本读取了 patch 文件、requirements 文件或项目内配置，必须把它们显式加入 `inputs`。daemon 不会猜测语言生态，也不会自动扫描仓库。

## `inputCommands`

`inputCommands` 是“除文件外的动态输入”。每条命令：

- 用 Bash 执行；
- 与 `command` 使用相同的 `cwd`、用户环境和 `PATH`；
- 必须 exit code 为 `0`；
- 只有 **command 原文 + stdout 原始字节** 参与 Workdir Cache 复用判断；
- stderr 不参与判断，只用于错误日志；
- 失败、超时或输出超限时，本次 Workdir Cache 准备失败，并以 source-only workdir 启动，不复用旧 entry。

`inputCommands` 必须无副作用、输出稳定、不得输出 secret。stdout 会写入摘要计算过程，manifest 只保存 stdout 的 SHA-256；但命令输出仍可能出现在调试链路中，不能把 token、私钥、registry 凭据等写到 stdout。

示例：Node 工具链版本变化时重建：

```json
"inputCommands": ["node --version", "npm --version"]
```

示例：Python 工具链版本变化时重建：

```json
"inputCommands": ["python --version", "uv --version"]
```

示例：如果用户认为全局 npm 配置变化应触发重建，可以显式声明稳定的查询命令：

```json
"inputCommands": [
  "node --version",
  "npm --version",
  "npm config get install-strategy",
  "npm config get legacy-peer-deps"
]
```

未声明的环境变化按稳定、受信任前提处理。例如 daemon 不会自动读取 `~/.npmrc`、pip config、系统库版本或 OS/arch；需要这些因素影响 cache 复用时，由仓库配置显式声明相应 `inputCommands`。

## `outputs`

`outputs` 声明 `command` 成功后可复制到新 workdir 的目录。每个 output 必须是已存在目录；文件 output 暂不支持。

示例：

```json
"outputs": ["node_modules"]
```

可以声明嵌套目录：

```json
"outputs": ["dist/assets"]
```

hydrate 过程是全有或全无：任一 output 复制失败时，daemon 会丢弃半成品，重新创建干净 source-only workdir，并报告 Workdir Cache warning。

## 失败语义

Workdir Cache 是加速层，不是启动前置条件。

- config 无效、`inputCommands` 失败、`command` 失败、output 校验失败：daemon 保留旧 published cache，但当前 workdir 不复用旧 cache；最终以 source-only workdir 启动并报告 warning。
- hydrate 失败：daemon 丢弃带部分 outputs 的临时目录，重新创建 source-only workdir 并报告 warning。
- Git source clone 失败：沿用现有 clone 错误路径。
- `init.sh` 失败：沿用现有 init 错误路径。

关键原则：**旧 cache 不能兜底新 input**。如果当前输入与旧 published entry 不匹配，旧 entry 只保留给未来仍匹配旧输入的请求，不能用于当前 workdir。

## 当前仓库配置

本仓库的 `.beecodeai/workdir-cache.json` 缓存两组 Node 依赖：

```json
{
  "version": 1,
  "entries": [
    {
      "id": "daemon-node",
      "cwd": "daemon",
      "command": "npm ci",
      "inputs": ["package.json", "package-lock.json", ".npmrc"],
      "inputCommands": ["node --version", "npm --version"],
      "outputs": ["node_modules"]
    },
    {
      "id": "webapp-node",
      "cwd": "webapp",
      "command": "npm ci",
      "inputs": ["package.json", "package-lock.json", ".npmrc"],
      "inputCommands": ["node --version", "npm --version"],
      "outputs": ["node_modules"]
    }
  ]
}
```

`.beecodeai/init.sh` 只保留每个 workdir 的动态副作用：Git hooks 恢复和可选开发 DB 复制。依赖安装属于 Workdir Cache。
