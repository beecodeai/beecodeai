# 架构决策记录 (ADR)

## ADR-001: 不建立 shared schemas 共享包

**日期**: 2026-06-28
**状态**: 已采纳

### 背景

beecodeai 是一个 monorepo，包含两个独立包：

| 包 | 定位 | 通信方式 |
|----|------|----------|
| `daemon` | 电脑端守护进程 | HTTP + WebSocket API |
| `webapp` | 手机 APP (APK) | 通过局域网连接 daemon |

两个包各自维护了自己的类型定义（`daemon/src/schemas/` 和 `webapp/src/lib/schemas/`），存在表面重复。讨论是否建立 `packages/shared/` 统一管理共享类型。

### 决策

**不建立 shared schemas 包，保持各包独立维护自己的类型定义。**

### 理由

1. **网络边界即契约边界**。前后端通过 HTTP/WebSocket 通信，API 接口本身就是契约。各自独立实现接口理解是正确的解耦模式。

2. **向后兼容是硬约束**。手机 APP 通过 APK 分发，用户不会随 daemon 更新而立即更新 APP。daemon API 变更必须保持向后兼容，共享类型不能消除这个约束。

3. **实际重复量很小**。表面上有 16 个同名文件，但其中 12 个是双方各自从 `@anthropic-ai/claude-agent-sdk` 的正常重导出（不是真正的代码重复）。真正需要对齐的 REST 接口类型只有约 300 行，手工维护成本远低于建立共享包的基础设施成本。

4. **避免跨边界耦合**。共享包会让 daemon 和 webapp 通过类型定义产生编译时耦合，改变一个字段需要同时修改三个位置（daemon + webapp + shared），破坏独立演进能力。

### 共享内容的判断标准

| 适合共享 | 不适合共享 |
|----------|------------|
| Method 路径常量 (如 `'task/create'`) | SDK 重导出类型 |
| ErrorCode 枚举 | Zod 运行时 schema |
| — | daemon 内部请求校验 (wire-inbound) |
| — | 业务配置类型 |

当前项目规模下，即使适合共享的内容（method 路径、error code）也暂时保持各自维护，**等到出现因类型不同步导致的 bug 时再重新评估**。

### 参考

- [任务 #beecodeai_64 讨论](mention://task/beecodeai_64)
