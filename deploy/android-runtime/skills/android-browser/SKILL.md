---
name: android-browser
description: 手机 App 里有一个不出现在屏幕上、后台运行的浏览器。要打开网页、执行页面 JS、点按填表、把 HTML 渲染成图片或截图时用它：先用 browser start/acquire 拿 CDP 地址，再用标准 CDP 客户端驱动；没有单独的页面操作命令。
---

# 浏览器控制

App 里跑着一个不出现在屏幕上、后台运行的浏览器（系统 WebView），主机版和接入器模式都有。它把标准 CDP 暴露在本机回环地址上，页面操作由你用 CDP 自己完成。

## 命令

四个命令都幂等；默认输出 CDP 地址，`--json` 输出完整结果。

```sh
browser start                     # 启动实例，输出 ws://127.0.0.1:<port>/devtools/browser?token=...
browser acquire --timeout 30m     # 占用实例（同一时刻只有一个 holder）；被占用时报出当前 holder
browser acquire --force           # 确认对方不用了，强取实例
browser release                   # 释放自己的占用；--close 立即关闭实例
browser close                     # 关闭实例（幂等）
```

- holder 默认取 `BEECODEAI_SESSION_CONTEXT` 的 agentId/taskId，拼成 `agent-<agentId>/task-<taskId>`；没有上下文时用 `--holder` 显式传入。
- 实例没人占用、也没有 CDP 流量时，5 分钟后自动关闭；`--timeout` 只决定没有流量时占用保留多久，有流量会续期。
- 浏览器数据和登录状态持久化：关闭实例不删 cookie/localStorage；重建后页面是 `about:blank`，登录态还在。

## 页面环境

- 视口固定 `390×844 CSS @2x`（DPR=2，截图/全页截图都是 `780×1688` 起）；UA 是移动端，站点给移动版单列。
- 不要用 `Emulation.setDeviceMetricsOverride` 硬切视口：表面尺寸固定，切了会出横向重复伪影。需要桌面版页面时，本能力不提供。
- 要更清晰的截图用 `Page.captureScreenshot` 的 `clip.scale`（例如 2），不要改视口。

## 连 CDP

唯一入口是 start/acquire 给出的 ws 地址（浏览器级 CDP 端点，`?token=` 是实例凭证）：

```js
const url = (await $\`browser start\`).text().trim()
// 标准 CDP：Target.getTargets → Target.attachToTarget(flatten) → Runtime.evaluate / Page.navigate / Page.captureScreenshot
```

- Puppeteer：`puppeteer.connect({ browserWSEndpoint: url })`。
- Playwright：`chromium.connectOverCDP(url)`。
- 不要用 http 入口（`browserURL`）：那里拿到的是不带 token 的地址，连不上。
- 客户端库的兼容性跟 WebView 版本走：WebView 114 上 Puppeteer 拿不到页面、Playwright 报 `Browser context management is not supported`，这时用 raw CDP（`Target.getTargets` → `attachToTarget` → `Runtime.evaluate`）直接驱动。
- 只有一个页面，不支持 `Target.createTarget`（新开标签）。page 级 `/devtools/page/<id>` 不要用：WebView 不接受带 `?token=` 的 page 路径，而且 `Target.*` 在 page 端点上返回 `Not allowed`；统一用浏览器级地址。

## 限制

- 不支持下载、PDF、file:// 和插件。
- Android 9 以下不支持（命令会报「不支持」）。
- 控制面在 App 停止服务后消失：先启动本机服务，再调用命令。

## 退出码

`0` 成功、`1` 用法错误、`2` 被占用、`3` 系统不支持、`4` 控制面不可达（服务没启动）、`5` controlToken 不匹配、`6` 浏览器实例起不来（稍后重试；App 会自动恢复）。脚本按退出码分支。
