import path from 'node:path'
import babel from '@rolldown/plugin-babel'
import tailwindcss from '@tailwindcss/vite'
import react, { reactCompilerPreset } from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export function resolveWebBase(value = process.env.BEECODEAI_WEB_BASE) {
  if (value === undefined) return './'
  if (value === '/') return value
  throw new Error('BEECODEAI_WEB_BASE must be / when provided')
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
  },
  // Capacitor: 用相对路径，WebView 用 capacitor:// 协议加载
  base: resolveWebBase(),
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
