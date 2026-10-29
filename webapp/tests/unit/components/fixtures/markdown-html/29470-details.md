<details>
<summary>复现、预期与验收</summary>

- 复现步骤：
  1. macOS arm64（Apple Silicon），Node v24.18.1
  2. `npx --yes @deepseek-ai/dsh web` 或 `bunx @deepseek-ai/dsh web`（@deepseek-ai/dsh@0.1.0-rc.6）
- 实际结果：boot 阶段崩溃，`cordis-plugin-hmr` 报 `--expose-internals is required for HMR service`；改用 `node --expose-internals <bin> web` 可正常启动
- 预期结果：官方 README 声明的 `npx` 入口能直接启动
- 环境：macOS arm64，Node v24.18.1，Bun 1.3.14，@deepseek-ai/dsh 0.1.0-rc.6
- 根因分析：
  - `cordis-plugin-hmr` 需要 Node 内部 ESM loader，只能通过 `--expose-internals` 获得
  - fallback 原生插件 `node-addon-require-builtin` 在 macOS arm64 上加载失败：`Unsupported/no-getter (arm64 getter is not optional-bti-ldr-x0-this-imm-ret)`
  - bun 运行时没有 `internal/modules/esm/loader`，`bunx` 必然失败
- 建议：
  1. bin 入口检测 `process.execArgv` 无 `--expose-internals` 时自动 re-exec 注入（已在本地 fork 中实现并验证：node / npx / bunx 全入口可用）
  2. 至少改善报错信息，指引用户用 `node --expose-internals <bin> web` 启动
- 验收条件：README 声明的 `npx` 入口在 macOS arm64 上可直接启动 dsh web

</details>
