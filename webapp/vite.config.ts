import path from 'node:path'
import babel from '@rolldown/plugin-babel'
import tailwindcss from '@tailwindcss/vite'
import react, { reactCompilerPreset } from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'
import { assemblePdfjsViewer } from './scripts/assemble-pdfjs-viewer.mjs'

// 内嵌官方 PDF.js viewer：开发/构建前把 vendored viewer 应用与 pdfjs-dist 核心组装到
// public/pdfjs-viewer（已 gitignore）。predev/prebuild 也会调用（幂等），这里再挂 hook，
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

export default defineConfig({
  plugins: [
    pdfjsViewerAssets(),
    babel({
      presets: [reactCompilerPreset()],
    }),
    react(),
    tailwindcss(),
  ],
  define: {
    __BEECODEAI_BUILD_ID__: process.env.BEECODEAI_BUILD_ID
      ? JSON.stringify(process.env.BEECODEAI_BUILD_ID)
      : 'undefined',
    __BEECODEAI_APP_ENV__: JSON.stringify(process.env.BEECODEAI_APP_ENV || 'dev'),
  },
  base: '/',
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    host: '0.0.0.0',
    port: 9380,
  },
})
