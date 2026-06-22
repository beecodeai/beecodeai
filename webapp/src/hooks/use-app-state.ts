/**
 * useAppState — APP 全局状态管理
 *
 * 状态机驱动 UI，替代传统的路由跳转方案。
 *
 * 状态流转：
 *   init → loading → ready
 *   init → setup（未配置）
 *   loading → error（加载失败）
 *   error → loading（重试）
 *   setup → init（配置完成）
 */

import { useCallback, useEffect, useState } from 'react'
import { STORAGE_KEYS } from '@/constants/config.js'
import { ensureConnected, getClient, initClient } from '@/services/agent-client.js'
import { initAppData } from '@/services/app-init.js'

// ---------------------------------------------------------------------------
// 类型定义
// ---------------------------------------------------------------------------

export type AppStatus = 'init' | 'loading' | 'setup' | 'ready' | 'error'

export interface AppState {
  status: AppStatus
  error: string | null
  retry: () => void
  handleSetupComplete: () => void
}

// ---------------------------------------------------------------------------
// Hook 实现
// ---------------------------------------------------------------------------

export function useAppState(): AppState {
  const [status, setStatus] = useState<AppStatus>('init')
  const [error, setError] = useState<string | null>(null)

  const init = useCallback(async () => {
    const url = localStorage.getItem(STORAGE_KEYS.DAEMON_URL)

    // 未配置 → 显示 Setup
    if (!url) {
      setStatus('setup')
      return
    }

    // 已配置 → 加载数据
    setStatus('loading')
    setError(null)

    try {
      // 如果 client 未初始化，先初始化
      if (!getClient()) {
        initClient(url)
      }

      // WS 连接与 HTTP 数据加载并行，互不阻塞
      const [, dataResult] = await Promise.allSettled([ensureConnected(), initAppData()])

      // HTTP 数据加载失败则进入错误页，WS 连接失败不阻塞
      if (dataResult.status === 'rejected') {
        throw dataResult.reason
      }
      setStatus('ready')
    } catch (e) {
      const message = e instanceof Error ? e.message : '初始化失败'
      setError(message)
      setStatus('error')
    }
  }, [])

  // 初始化
  useEffect(() => {
    init()
  }, [init])

  // Setup 完成后重新初始化
  const handleSetupComplete = useCallback(() => {
    init()
  }, [init])

  // 重试
  const retry = useCallback(() => {
    setError(null)
    init()
  }, [init])

  return { status, error, retry, handleSetupComplete }
}
