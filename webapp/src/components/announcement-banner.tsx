import { ChevronRight, Megaphone } from 'lucide-react'
import { useNavigate } from 'react-router'
import { isAnnouncementActive, useAnnouncementReadId } from '@/services/announcement'
import { useCloudConfig } from '@/services/cloud-config'

/** 任务首页公告条：只在有任务、正常列表里由 TaskList 渲染。 */
export function AnnouncementBanner() {
  const navigate = useNavigate()
  const { manifest, status } = useCloudConfig()
  const readId = useAnnouncementReadId()
  if (status === 'loading') return null
  const announcement = manifest?.announcement
  if (!announcement || readId === announcement.id || !isAnnouncementActive(announcement))
    return null

  return (
    <button
      type="button"
      aria-label="查看公告"
      onClick={() => navigate('/announcements?from=task')}
      className="mx-3 mb-3 flex w-[calc(100%-1.5rem)] items-center gap-2.5 rounded-lg bg-announcement px-3 py-2.5 text-left transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)] focus-visible:ring-offset-1"
    >
      <Megaphone size={18} className="shrink-0 text-primary" aria-hidden />
      <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
        {announcement.title}
      </span>
      <ChevronRight size={16} className="shrink-0 text-muted-foreground" aria-hidden />
    </button>
  )
}
