import path from 'node:path'
import babel from '@rolldown/plugin-babel'
import tailwindcss from '@tailwindcss/vite'
import react, { reactCompilerPreset } from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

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
