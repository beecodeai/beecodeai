# Runtime 验收 runbook

`daemon verify-runtime` 正式考卷的执行合同与本地实测工作流。构建产出的 controller bundle 与考卷格式见 [release-build.md](./release-build.md) 与 [deploy/acceptance/README.md](../deploy/acceptance/README.md)。

## 考卷纪律

- adapter 负责各 SDK 原生工具/事件/取消/错误方言到 canonical 合同的翻译；考卷不写死 Runtime 工具名、模型名或分支，题目统一业务意图，评分只断言公共 canonical 事实。
- 需要系统回复的探针设计成所有 Runtime 都可执行的统一复合动作，不把 Qwen run_shell_command 等方言特例扩散进考卷。
- 改考卷、adapter 合同或验收入口后，按声明范围重新生成制品并重跑对应矩阵；跨代制品的摸底结果只是诊断历史，不能拼接成统一支持声明。
- 严格考卷失败必须如实保留，不能放宽提示词或评分掩盖；Claude active-turn 的 queued command 可能只写 CLI 队列未进模型上下文，steer 失败先修注入链路并用固定制品复测，再判断模型质量。

## multipass 实测工作流

在 multipass VM 里实测宿主 daemon TS 代码的轻量法：`bun build harness.ts --target=bun --outfile bundle.js` 把被审源码+依赖打成单文件，只需向 VM 传输 bundle + bun 二进制，免传 node_modules。

- 坑：multipassd 有 PrivateTmp，`multipass transfer` 读不到 shell 的 /tmp——文件放 /home/ubuntu 再传。
- 宿主代理监听 `*:7897`，VM 用默认网关 IP +7897 可达；但代理变量必须写进 VM 用户 `~/.profile` 才能被 daemon 的 login shell 采集（NO_PROXY 保 loopback，只设会话 env 不够）。
- 收尾：`multipass delete --purge` + 清宿主临时文件。
