# UI 设计对比图工作流

> 更完整的原型设计规范（真实 webapp POC、覆盖、流程、证据、评审清单）见 [prototype-design.md](./prototype-design.md)。本文只保留截图、图标、token 的技术细节。

做 webapp UI 设计方案对比图时，不要手绘线框，用独立 HTML + App 真实 token 渲染 360px 手机框后截图。

## 数据源

- 颜色/字号/行高 token：`webapp/src/index.css`（primary #1976d2、页面底 #f2f3f5、分组白卡 mx-3 rounded-2xl、分隔线 slate-100）
- lucide 图标：`webapp/node_modules/lucide-react/dist/esm/icons/<name>.js` 的 `__iconNode` 数组转 SVG（解析时无引号 key 需加引号再 JSON.parse；个别文件解析失败可直接硬编码标准 path）
- 自绘 Session 状态图标：`webapp/src/components/session-state-visuals.ts` 的 path 数据

## 截图

- 用仓库内 `webapp/node_modules/playwright-core`，但其版本常新于已安装浏览器，必须显式 `executablePath` 指向 `~/.cache/ms-playwright/chromium-*/chrome-linux64/chrome`，否则报 executable doesn't exist。
- 坑：手机框套在纵向 flex 容器里 `flex: 0 0 360px` 会变成高度 360 裁掉内容；应写 `flex: 0 0 auto` + `width: 360px`。

## 量化验证

量化对比用 `page.evaluate` 读 clientWidth/scrollWidth 验证截断和溢出，比目测截图可靠。
