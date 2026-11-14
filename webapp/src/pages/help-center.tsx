import { ChevronRight, MessageCircle } from 'lucide-react'
import { useLocation, useNavigate } from 'react-router'
import { DownloadCard } from '@/components/download-card'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { isAnnouncementActive } from '@/services/announcement'
import { useCloudConfig } from '@/services/cloud-config'
import { hasLocalRuntime } from '@/services/local-runtime'
import { openLink } from '@/utils/open-link'

const HELP_DOCS_URL = 'https://code.ezboti.com/docs/'

export function HelpCenterPage() {
  const navigate = useNavigate()
  const location = useLocation()
  const { manifest, phase } = useCloudConfig()
  const announcement = phase === 'loading' ? null : manifest?.announcement
  const announcementActive = Boolean(announcement && isAnnouncementActive(announcement))
  const announcementClickable = phase === 'error' || announcementActive
  const announcementDesc =
    phase === 'loading'
      ? '正在加载公告…'
      : phase === 'error' && !announcement
        ? '公告加载失败'
        : announcement && isAnnouncementActive(announcement)
          ? announcement.title
          : '暂无公告'

  return (
    <PageLayout className="bg-muted">
      <PageHeader title="帮助中心" backButton={location.key !== 'default'} />
      <div
        className="flex-1 overflow-auto px-3 py-4"
        style={{ paddingBottom: 'calc(1rem + var(--safe-area-bottom))' }}
      >
        <div className="mx-auto w-full max-w-2xl space-y-4">
          <button
            type="button"
            onClick={() => navigate('/support')}
            className="flex w-full items-center gap-3 rounded-lg bg-background px-4 py-4 text-left active:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)] focus-visible:ring-offset-2"
          >
            <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-accent text-primary">
              <MessageCircle size={20} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-[17px] font-semibold text-foreground">联系开发者</span>
              <span className="mt-0.5 block text-xs text-muted-foreground">
                安装、使用、合作，加微信
              </span>
            </span>
            <ChevronRight size={18} className="shrink-0 text-muted-foreground/50" />
          </button>

          {!hasLocalRuntime() && <DownloadCard />}

          <div className="divide-y divide-border/50 overflow-hidden rounded-lg bg-background">
            <HelpRow
              title="公告"
              desc={announcementDesc}
              disabled={!announcementClickable}
              onClick={() => navigate('/announcements?from=help')}
            />
            <HelpRow
              title="使用帮助"
              desc="安装、配置与常见问题"
              onClick={() => void openLink(HELP_DOCS_URL)}
            />
            <HelpRow
              title="诊断日志"
              desc="查看客户端与连接记录"
              onClick={() => navigate('/diagnostics')}
            />
            <HelpRow title="关于" desc="版本信息" onClick={() => navigate('/about')} />
          </div>
        </div>
      </div>
    </PageLayout>
  )
}

function HelpRow({
  title,
  desc,
  disabled = false,
  onClick,
}: {
  title: string
  desc: string
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-disabled={disabled || undefined}
      className="flex w-full items-center gap-3 px-4 py-3.5 text-left active:bg-muted/50 disabled:cursor-default disabled:active:bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)] focus-visible:ring-inset"
    >
      <span className="min-w-0 flex-1">
        <span className="block text-[17px] text-foreground">{title}</span>
        <span className="mt-0.5 block truncate text-xs text-muted-foreground">{desc}</span>
      </span>
      <ChevronRight size={18} className="shrink-0 text-muted-foreground/50" />
    </button>
  )
}
