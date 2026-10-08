import { ShieldAlert } from 'lucide-react'
import type { BackupAlert } from '@/lib/sdk/modules/server'

/**
 * 首页左上角备份角标。
 *
 * 只在 alert.active 时渲染（如备份失败 / 备份未执行 / 上次未完成 / 恢复演练陈旧）；与电脑健康角标并列、各自独立点击，不聚合。
 * 可见性（仅超管）由调用方决定：非超管直接传 alert=null。
 */
export function BackupAlertBadge({
  alert,
  onClick,
}: {
  alert: BackupAlert | null
  onClick: () => void
}) {
  if (!alert?.active) return null
  return (
    <button
      type="button"
      onClick={onClick}
      className={alert.reason === 'failure' ? 'text-destructive' : 'text-amber-500'}
      aria-label={alert.text ?? '备份异常'}
    >
      <ShieldAlert size={15} />
    </button>
  )
}
