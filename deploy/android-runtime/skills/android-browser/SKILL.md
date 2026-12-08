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
browser start --width 540 --height 720  # 按指定视口（CSS 像素）启动；尺寸不同会重建实例
browser acquire --timeout 30m     # 占用实例（同一时刻只有一个 holder）；被占用时报出当前 holder
browser acquire --force           # 确认对方不用了，强取实例
browser release                   # 释放自己的占用；--close 立即关闭实例
browser close                     # 关闭实例（幂等）
```

- holder 默认取 `BEECODEAI_SESSION_CONTEXT` 的 agentId/taskId，拼成 `agent-<agentId>/task-<taskId>`；没有上下文时用 `--holder` 显式传入。
- 实例没人占用、也没有 CDP 流量时，5 分钟后自动关闭；`--timeout` 只决定没有流量时占用保留多久，有流量会续期。
- 浏览器数据和登录状态持久化：关闭实例不删 cookie/localStorage；重建后页面是 `about:blank`，登录态还在。

## 页面环境

- 视口：`browser start --width 540 --height 720` 按 CSS 尺寸准备实例（截图是宽高各 2 倍）；不带尺寸时复用现有实例，没有实例则按手机屏幕物理分辨率建（截图 = 屏幕像素，`--json` 给 CSS）；只带一边时另一边沿用当前实例（没有实例用屏幕那一维）。UA 是移动端，站点给移动版单列。
- 视口是实例属性：尺寸不同会直接重建（页面回 `about:blank`、旧 CDP 地址失效）。上限是这台手机编码器真正能编的尺寸（启动时试编一次判定），超出报错并给当前值；`start`/`close` 不检查 holder，`acquire` 才检查。
- 一次截图的有效内容就是一个表面；不要用 `Emulation.setDeviceMetricsOverride` 想让一张截图拍全：超出的部分会平铺重复。宽卡片、长页面按下面的切片法出图。
- 查看器不阻塞操作：换尺寸（服务端关流）后它会自动重连显示新画面，不需要先关查看器；页面静止没有新帧不会触发重连。连续 4 次「刚拿到就结束」才停在「画面没有连上 / 重试」。
- 截图和查看画面是两个能力：编码器能编不等于手机能播，可播尺寸因机型而异（HUAWEI ≤ 2400×2160、Redmi ≤ 2400×2400；1200×1688 → 2400×3376 两台都播不了）。超出时截图正常、查看器打不开，属于已知边界。
- 要更清晰的截图用 `Page.captureScreenshot` 的 `clip.scale`（例如 2），不要改视口。

## 整页出图（切片）

一次 `Page.captureScreenshot` 只能拿到**一个截图表面**大小的有效内容；`clip` 的宽或高超出表面时，图片尺寸会跟着变大，但超出部分是同一块画面平铺重复（实测：390×1688 的一列截图里，顶部方块在 y=0 和 y=1688 各出现一次；390×5000 重复到 10000 px）。所以宽卡片、长页面都要切片再拼：

- **表面尺寸不要写死**：先量一张不传 `clip` 的截图（普通页面上量即可，实测 1200 宽卡片页返回 780×1688），像素 ÷ DPR 就是当前表面（例如默认实例在 HUAWEI 上是 1080×2240 ÷ 2 = 540×1120），再按它切片；平台以后改表面尺寸会自动跟上。量之前不要做 override——override 之后不传 `clip` 的图会变成平铺的大图（实测 1600×3376），量出来是错的。
- 不要拿 `visualViewport`/`screen` 当表面：`setDeviceMetricsOverride` 之后它们会变（实测 vh 822.9、548.6，screen 800×1688），截图表面没变。
- 布局视口跟内容走：普通移动页 `innerWidth` 等于表面宽 ÷ DPR（带不带 `<meta name="viewport">` 都一样），内容更宽时撑到内容宽度（实测 600 宽内容 → 608、1200 宽卡片 → 1200）；以 `document.documentElement.scrollWidth/scrollHeight` 为准。
- 按表面切片：`clip = {x: 列×表面宽, y: 行×表面高, width: 表面宽, height: 表面高}`；`clip.scale` 默认 1（DPR 2 已经是 2 倍像素）。
- 每片 `表面宽×DPR` × `表面高×DPR`，按 `(列×表面宽×DPR, 行×表面高×DPR)` 拼回整页；末列末行按 `scrollWidth/scrollHeight` 剩下的裁。每片即 表面宽×DPR × 表面高×DPR（HUAWEI 默认每片 1080×2240、按 (列×1080, 行×2240) 拼）。
- 实测（在旧的 390×844 固定表面下）：1200×1688 卡片 4 列 × 2 行 = 8 片，拼出 2400×3376，四角各一次、无重复；800 宽布局（override 设宽度）6 片拼出 1600×3376，末列 20 CSS 按 40 px 裁。
- 换排版宽度才用 `setDeviceMetricsOverride`；它只改排版宽度，不改截图表面。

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
- 只有一个页面，不支持 `Target.createTarget`（新开标签）。要出图的工具可以复用这一页：先 `browser acquire` 拿独占、渲染完 `release`；平台只提供这一页，能不能复用由调用方自己定（`ezboti-gzh` 的做法是只复用 `about:blank` 或它自己的 `card-render.invalid`，其它页面直接报 `HTML_BACKEND_FAILED`、message「唯一页面不是空白页，无法安全复用」，不接管也不 reset），所以渲染前要保证页面空白。必须新开独立渲染会话、又没有单页复用能力的工具仍会报「不支持创建独立渲染会话」。page 级 `/devtools/page/<id>` 不要用：WebView 不接受带 `?token=` 的 page 路径，而且 `Target.*` 在 page 端点上返回 `Not allowed`；统一用浏览器级地址。

## 限制

- 不支持下载、PDF、file:// 和插件。
- Android 9 以下不支持（命令会报「不支持」）。
- 控制面在 App 停止服务后消失：先启动本机服务，再调用命令。

## 退出码

`0` 成功、`1` 用法错误、`2` 被占用、`3` 系统不支持、`4` 控制面不可达（服务没启动）、`5` controlToken 不匹配、`6` 浏览器实例起不来（稍后重试；App 会自动恢复）。脚本按退出码分支。
