import typography from '@tailwindcss/typography'
import type { Config } from 'tailwindcss'

/**
 * Tailwind v3 配置：v4 的 CSS-first 主题（原 src/index.css 里的 `@theme`）在这里等价表达。
 *
 * 为什么固定在 v3：v4 产物依赖 CSS 级联层（`@layer`，Chrome 99+）与 `color-mix()`（Chrome 111+），
 * 旧版 Android WebView（Chromium 88–98）会把整段样式丢弃，页面变成无样式。
 *
 * 颜色的通道值（`--<token>-rgb`）定义在 src/index.css；这样透明度修饰符
 * （`bg-primary/10`）仍能生成 `rgb(var(--primary-rgb) / .1)`。
 */
const color = (token: string) => `rgb(var(--${token}-rgb) / <alpha-value>)`

export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        background: color('background'),
        foreground: color('foreground'),
        brand: color('brand'),
        primary: { DEFAULT: color('primary'), foreground: color('primary-foreground') },
        secondary: { DEFAULT: color('secondary'), foreground: color('secondary-foreground') },
        muted: { DEFAULT: color('muted'), foreground: color('muted-foreground') },
        accent: { DEFAULT: color('accent'), foreground: color('accent-foreground') },
        announcement: color('announcement-surface'),
        destructive: {
          DEFAULT: color('destructive'),
          foreground: color('destructive-foreground'),
        },
        success: { DEFAULT: color('success'), foreground: color('success-foreground') },
        border: color('border'),
        input: color('input'),
        ring: color('ring'),
      },
      // 与 v4 的默认尺度对齐：v4 把 sm 提到 .25rem，并用 --radius 承载 `rounded`。
      borderRadius: {
        xs: '0.125rem',
        sm: '0.25rem',
        md: '0.375rem',
        lg: '0.5rem',
        xl: '0.75rem',
        '2xl': '1rem',
        '3xl': '1.5rem',
        DEFAULT: 'var(--radius)',
      },
      // v4 的默认边框 / ring 颜色是 currentColor，v3 是 gray-200 / blue-500。
      borderColor: { DEFAULT: 'currentColor' },
      divideColor: { DEFAULT: 'currentColor' },
      ringColor: { DEFAULT: 'currentColor' },
      ringWidth: { DEFAULT: '1px' },
      // v4 把 shadow-sm 提到旧 shadow 的强度。
      boxShadow: {
        sm: '0 1px 3px 0 rgb(0 0 0 / 0.1), 0 1px 2px -1px rgb(0 0 0 / 0.1)',
      },
      fontFamily: {
        sans: [
          'ui-sans-serif',
          'system-ui',
          'sans-serif',
          '"Apple Color Emoji"',
          '"Segoe UI Emoji"',
          '"Segoe UI Symbol"',
          '"Noto Color Emoji"',
        ],
        mono: [
          'ui-monospace',
          'SFMono-Regular',
          'Menlo',
          'Monaco',
          'Consolas',
          '"Liberation Mono"',
          '"Courier New"',
          'monospace',
        ],
      },
    },
  },
  plugins: [typography],
} satisfies Config
