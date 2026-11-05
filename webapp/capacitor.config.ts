import type { CapacitorConfig } from '@capacitor/cli'
import { deploymentDisplayName } from './src/constants/env'

// 打包时由 BEECODEAI_APP_ENV 注入（见 deploy/build-app.mjs）；本地默认 prod。
const APP_ENV = process.env.BEECODEAI_APP_ENV || 'prod'
const suffix = `.${APP_ENV}`
// prod 是生产交付代号：包名仍为 .prod，显示名固定「艺爪编程」；其余代号保留后缀便于并行调试。
const displayName = deploymentDisplayName(APP_ENV)

const config: CapacitorConfig = {
  appId: `com.beecodeai.app${suffix}`,
  appName: displayName,
  webDir: 'dist',
  server: {
    androidScheme: 'http',
  },
  android: {
    allowMixedContent: true,
    loggingBehavior: 'none', // 安全默认：正式包不带 Capacitor 插件日志；测试包(dev)由构建脚本覆盖为 production
    webContentsDebuggingEnabled: true, // release 构建也能用 chrome://inspect 调试
  },
  plugins: {
    Preferences: {},
    // @capacitor-community/safe-area 插件配置
    SafeArea: {
      // 初始假设 viewport-fit=cover 已设置，避免布局跳动
      initialViewportFitCover: true,
      // 检测 viewport-fit=cover meta 标签变化
      detectViewportFitCoverChanges: true,
    },
    // 禁用 Capacitor 内置的 SystemBars CSS 变量注入
    // 因为 safe-area 插件已处理，且 SystemBars 注入会在 DOM ready 前执行导致 null 错误
    SystemBars: {
      insetsHandling: 'disable',
    },
  },
}

export default config
