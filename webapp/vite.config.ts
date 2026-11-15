import path from 'node:path'
import babel from '@rolldown/plugin-babel'
import legacy from '@vitejs/plugin-legacy'
import react, { reactCompilerPreset } from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'
import { assemblePdfjsViewer } from './scripts/assemble-pdfjs-viewer.mjs'
import { MODERN_TARGETS } from './src/browser-floor'

// 内嵌官方 PDF.js viewer：开发/构建前把 vendored viewer 应用与 pdfjs-dist 核心组装到
// public/pdfjs-viewer（已 gitignore）。predev/prebuild 也会调用，这里再挂 hook，
// 覆盖直接跑 `vite` / `vite build` 的入口。
function pdfjsViewerAssets(): Plugin {
  return {
    name: 'pdfjs-viewer-assets',
    async buildStart() {
      await assemblePdfjsViewer()
    },
    async configureServer() {
      await assemblePdfjsViewer()
    },
  }
}

// 开发代理目标：默认本机 Server 开发端口；连别的 Server 时用同一个变量覆盖。
const serverUrl = process.env.BEECODEAI_SERVER_URL?.trim() || 'http://127.0.0.1:9630'

/** 静态 index.html 的 title 也按部署代号生成；host 启动后由 main.tsx 覆盖为「主机<代号>」。 */
function deploymentTitle(): Plugin {
  return {
    name: 'deployment-title',
    transformIndexHtml(html) {
      const deployment = process.env.BEECODEAI_APP_ENV || 'prod'
      const title = deployment === 'prod' ? '艺爪编程' : `艺爪编程${deployment.toUpperCase()}`
      return html.replace(/<title>.*?<\/title>/, `<title>${title}</title>`)
    },
  }
}

export default defineConfig({
  plugins: [
    pdfjsViewerAssets(),
    deploymentTitle(),
    babel({
      presets: [reactCompilerPreset()],
    }),
    react(),
    legacy({
      // 浏览器下限只在这里声明一次：Chromium 88（Android System WebView）与 Safari 15
      // （iOS 15 对应的 WKWebView）。
      //
      // 注意 `build.target` 在这个模式下是无效的——插件总会用 modernTargets 覆盖它
      // （构建日志会给出 "plugin-legacy overrode 'build.target'" 提示），所以下限必须写在这里，
      // 语法降级与 core-js 选择都由它派生。88 已支持原生 ES module，因此不生成 SystemJS 旧包。
      renderLegacyChunks: false,
      modernPolyfills: true,
      modernTargets: MODERN_TARGETS,
    }),
  ],
  define: {
    __BEECODEAI_BUILD_ID__: process.env.BEECODEAI_BUILD_ID
      ? JSON.stringify(process.env.BEECODEAI_BUILD_ID)
      : 'undefined',
    __BEECODEAI_APP_ENV__: JSON.stringify(process.env.BEECODEAI_APP_ENV || 'prod'),
  },
  base: '/',
  build: {
    // 提示页要在低于下限的内核上正常显示，而 CSS 压缩会按构建下限（chrome88）把
    // top/right/bottom/left 这类写法升级成 inset、把逻辑属性升级成 inset-inline-* 等
    // 新语法（都是 Chrome 87+）。cssTarget 钉在实测过的最老内核（WebView 69 / Chrome 69）
    // 上，宁可多几个前缀、多 3KB，也不让这些写法漏进产物。
    //
    // 边界：钉住后逻辑属性会被改写成物理方向，RTL 语义会变。当前只有 zh-CN，
    // 按此接受；将来真做 RTL 时，这里要重新评估（或改用不受压缩影响的写法）。
    cssTarget: 'chrome69',
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    host: '0.0.0.0',
    port: 9380,
    // 开发态与生产同源：页面在 9380，接口与下载都代理到 Server，不为开发放行 CORS 来源。
    proxy: {
      '/api': { target: serverUrl, changeOrigin: true, ws: true },
      '/dl': { target: serverUrl, changeOrigin: true },
    },
  },
})
