import { cpSync } from 'node:fs'
import path from 'node:path'
import babel from '@rolldown/plugin-babel'
import tailwindcss from '@tailwindcss/vite'
import react, { reactCompilerPreset } from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// PDF.js 的 CMap 与标准字体是运行时按文件名拉取的静态资源，PDF.js 不会通过 JS import 打包它们。
// 构建/开发时把它们放到 public/pdfjs（已 gitignore），由 Vite 作为静态资源发布。
const pdfjsAssetDirs = ['cmaps', 'standard_fonts'] as const
for (const dir of pdfjsAssetDirs) {
  cpSync(path.resolve('node_modules/pdfjs-dist', dir), path.resolve('public/pdfjs', dir), {
    recursive: true,
  })
}

export default defineConfig({
  plugins: [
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
