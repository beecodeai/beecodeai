/**
 * LoadingScreen — APP 加载动画
 *
 * 替代原 Splash 页面，显示加载进度。
 */

import { useEffect, useState } from 'react'
import { BrandMark } from '@/components/brand-mark'

export function LoadingScreen() {
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), 50)
    return () => clearTimeout(timer)
  }, [])

  return (
    <div className="flex flex-col items-center justify-center h-full gap-5">
      {/* Logo with fade-in and subtle float */}
      <div
        className={`transition-all duration-700 ease-out ${
          visible ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-4'
        }`}
      >
        <BrandMark className="w-20 h-auto text-primary" />
      </div>

      {/* Title with staggered fade-in */}
      <div
        className={`text-center transition-all duration-700 ease-out delay-200 ${
          visible ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-4'
        }`}
      >
        <h1 className="text-2xl font-bold text-foreground tracking-tight">艺爪编程</h1>
        <p className="text-sm text-muted-foreground mt-1.5">指挥你的 AI 编程团队</p>
      </div>

      {/* Loading spinner with fade-in */}
      <div
        className={`transition-all duration-700 ease-out delay-400 ${
          visible ? 'opacity-100' : 'opacity-0'
        }`}
      >
        <div className="w-5 h-5 border-2 border-primary border-t-transparent rounded-full animate-spin" />
      </div>
    </div>
  )
}
