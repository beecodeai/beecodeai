import tailwindcss from '@tailwindcss/vite'
import react, { reactCompilerPreset } from '@vitejs/plugin-react'
import babel from '@rolldown/plugin-babel'
import path from 'path'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [
    babel({
      presets: [reactCompilerPreset()],
    }),
    react(),
    tailwindcss(),
  ],
  // Capacitor: 用相对路径，WebView 用 capacitor:// 协议加载
  base: './',
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    host: '0.0.0.0',
    port: 9380,
    proxy: {
      '/api': {
        target: 'http://localhost:9628',
        changeOrigin: true,
      },
      '/ws': {
        target: 'ws://localhost:9628',
        ws: true,
        changeOrigin: true,
      },
    },
  },
})
