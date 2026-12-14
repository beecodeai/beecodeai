# 接入新 Runtime Adapter

新 Runtime 只有依次通过 definition 接缝、L1 方言 fixture 和 L2 制品考卷，才具备进入正式支持声明的条件。共享 Worker 层不得增加 Runtime 类型分支。

## 1. 实现唯一 definition

在 `src/runtime/worker/runtime-worker-definition.ts` 注册一个 `ManagedRuntimeWorkerDefinition`：

- `buildStartConfig` 只负责该 Runtime 的启动字段；
- `cleanPrivateFiles` 清理该 Runtime 创建的私有临时文件或目录；
- `load(config)` 通过动态 import 加载 adapter，并返回 `IRuntimeSession`。

host 与 Worker 必须消费同一个 registry。SDK import 留在 `load` 边界内，不能因读取 registry 就在 host 进程评估 Runtime SDK。

## 2. 增加 L1 方言 fixture

用确定性 fixture 输入 Runtime SDK 的原生事件，断言输出公共 canonical 合同：

- assistant 消息只提交完整最终版；原始增量仍保留 raw；
- `tool_use` 与 `tool_result` 正确配对；
- interrupt、turn terminal、resume-invalid 映射为统一结构；
- 异常结束前 flush pending 数据，不静默丢弃未知事件。

方言差异在 adapter/L1 吸收，不能扩散到 L2 考卷。

## 3. 运行 L2 正式制品考卷

先构建并安装正式 daemon 发布包，再在目标平台执行制品内 CLI：

```bash
beecodeai daemon verify-runtime \
  --runtime <type> \
  --provider-config <path> \
  --json <report-path>
```

六个场景为 open first turn、tool call、active-turn input、interrupt、resume 和 close。题目只描述业务意图，不写 SDK 工具名或 Runtime 分支。resume v2 必须证明：

```text
S1 / R1 / W1 --真实 Worker crash--> S1 / R1 / W2
```

Session、Runtime Session、task、agent、workdir 和 Message Store 不变，仅 Worker instance 换代；invalid resume 必须结构化失败且零残留。

通过报告绑定 daemon Build ID/git SHA、平台架构、Runtime 版本、非敏感 provider identity 和报告内的 `curriculum.version`（当前 `runtime-adapter-v6`）。Linux、macOS、Windows 分别要求 `cgroup/clean`、`pgid/clean`、`windows-process/clean`；未执行的平台不得外推。

## 4. 进入正式支持声明

definition 接缝、该 Runtime 的 L1 fixture 和目标平台 L2 报告全部通过后，才可在正式 Runtime 标准测试（`deploy/acceptance` 的 `beecodeai-runtime-test` 考卷，quick 4 题 / full 8 或 9 题）中声明支持。L1 fixture、L2 考卷与 Runtime 标准测试证据不能互相替代，也不能拼接不同 daemon 制品或考卷版本的结果。
