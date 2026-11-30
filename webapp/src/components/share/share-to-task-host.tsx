/**
 * 系统分享入口：Android 把 SEND intent 交给原生插件，这里负责把面板打开。
 *
 * 只处理 Android；冷启动先取 pending，运行中监听 shareReceived。
 * 同一个分享 id 不重复打开（后台唤起 + 冷启动可能各来一次）。
 */
import { useEffect, useState } from 'react'
import { ShareToTaskPanel } from '@/components/share/share-to-task-panel'
import {
  addShareReceivedListener,
  getPendingShare,
  type SharePayload,
} from '@/services/share-target-native'

export function ShareToTaskHost() {
  const [sharing, setSharing] = useState<SharePayload | null>(null)

  useEffect(() => {
    let alive = true
    let lastId: string | null = null
    const show = (payload: SharePayload | null) => {
      if (!alive || !payload || payload.id === lastId) return
      lastId = payload.id
      setSharing(payload)
    }

    void getPendingShare()
      .then(show)
      .catch(() => undefined)
    const listener = addShareReceivedListener((payload) => show(payload))

    return () => {
      alive = false
      void listener.then((handle) => handle?.remove()).catch(() => undefined)
    }
  }, [])

  return <ShareToTaskPanel sharing={sharing} onClose={() => setSharing(null)} />
}
