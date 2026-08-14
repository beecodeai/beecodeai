# Production acceptance

本目录只保留 production acceptance 的测试。`bin/acceptance-production.mjs` 先执行无副作用的
source preflight，再做唯一一次 clean build；后续 runner 只加载 `dist/` 编译产物。

## 正式全量入口

```bash
npm run acceptance:production -- --acceptance-env-file=/absolute/path/to/gitignored.env
```

正式入口始终运行 canonical manifest 中全部九种 managed Runtime，并从 clean 状态连续执行
两轮。它不接受 runtime 过滤、webapp、保留 artifact 或其他旧模式参数。

## 独立诊断入口

```bash
npm run acceptance:production:diagnose -- \
  --runtime=<type> \
  --acceptance-env-file=/absolute/path/to/gitignored.env
```

诊断结果固定标记为 `diagnosticOnly`，不能计入或拼接成正式验收结果。

凭证文件必须位于仓库外或 gitignored 路径，权限不宽于 `0600`。runner 的输出、报告和
失败 artifact 均不得包含凭证值。
