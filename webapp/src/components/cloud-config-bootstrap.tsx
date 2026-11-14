import { useEffect } from 'react'
import { startCloudConfig } from '@/services/cloud-config'

/** 启动时只拉一次 manifest；不挂全局 UI，不阻塞启动。 */
export function CloudConfigBootstrap() {
  useEffect(() => {
    startCloudConfig()
  }, [])
  return null
}
