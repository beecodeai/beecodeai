import { AlertCircle, Loader2, Megaphone, RefreshCw } from 'lucide-react'
import { useNavigate, useSearchParams } from 'react-router'
import { MarkdownRenderer } from '@/components/markdown/markdown-renderer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import {
  isAnnouncementActive,
  markAnnouncementRead,
  useAnnouncementReadId,
} from '@/services/announcement'
import { refreshCloudConfig, useCloudConfig } from '@/services/cloud-config'

export function AnnouncementsPage() {
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const { manifest, phase } = useCloudConfig()
  const readId = useAnnouncementReadId()
  const from = searchParams.get('from')
  const announcement = manifest?.announcement

  const back = () => {
    if (window.history.length > 1) {
      navigate(-1)
      return
    }
    navigate(from === 'help' ? '/help' : '/home')
  }

  const done = () => {
    if (announcement) markAnnouncementRead(announcement.id)
    back()
  }

  if (phase === 'loading') {
    return (
      <PageLayout>
        <PageHeader title="公告" backButton fallbackPath={from === 'help' ? '/help' : '/home'} />
        <div className="flex flex-1 items-center justify-center">
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        </div>
      </PageLayout>
    )
  }

  if (phase === 'error' && !announcement) {
    return (
      <PageLayout>
        <PageHeader title="公告" backButton fallbackPath={from === 'help' ? '/help' : '/home'} />
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
          <AlertCircle size={32} className="text-destructive" />
          <p className="text-sm text-muted-foreground">公告加载失败，检查网络后重试。</p>
          <Button variant="secondary" onClick={() => void refreshCloudConfig()}>
            <RefreshCw size={16} className="mr-2" />
            重试
          </Button>
        </div>
      </PageLayout>
    )
  }

  if (!announcement || !isAnnouncementActive(announcement)) {
    return (
      <PageLayout>
        <PageHeader title="公告" backButton fallbackPath={from === 'help' ? '/help' : '/home'} />
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
          <Megaphone size={28} className="text-muted-foreground" />
          <p className="text-sm text-muted-foreground">暂无公告</p>
          <p className="text-xs text-muted-foreground/70">有新的产品通知时会显示在这里</p>
        </div>
      </PageLayout>
    )
  }

  const read = readId === announcement.id
  return (
    <PageLayout>
      <PageHeader title="公告" backButton fallbackPath={from === 'help' ? '/help' : '/home'} />
      <div
        className="flex-1 overflow-auto"
        style={{ paddingBottom: 'calc(1rem + var(--safe-area-bottom))' }}
      >
        <div className="mx-auto w-full max-w-2xl px-4 py-5">
          <h1 className="text-xl font-bold leading-8 text-foreground">{announcement.title}</h1>
          <div className="mt-4">
            <MarkdownRenderer content={announcement.body} />
          </div>
          {!read && (
            <Button className="mt-8 w-full" size="lg" onClick={done}>
              知道了
            </Button>
          )}
        </div>
      </div>
    </PageLayout>
  )
}
