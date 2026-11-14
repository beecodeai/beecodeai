import { Loader2, MessageCircle } from 'lucide-react'
import { useState } from 'react'
import { MarkdownRenderer } from '@/components/markdown/markdown-renderer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { useCloudConfig } from '@/services/cloud-config'
import { openLink } from '@/utils/open-link'

const HOME_URL = 'https://code.ezboti.com'

export function SupportPage() {
  const { manifest, phase } = useCloudConfig()
  const contact = manifest?.contact
  const sourceImageUrl = contact?.imageUrl
  const imageUrl =
    sourceImageUrl && /^https?:\/\//i.test(sourceImageUrl) ? sourceImageUrl : undefined
  const [failedImageUrl, setFailedImageUrl] = useState<string | null>(null)
  const imageFailed = failedImageUrl !== null && failedImageUrl === imageUrl

  return (
    <PageLayout className="bg-background">
      <PageHeader title="联系开发者" backButton fallbackPath="/help" />
      <div className="flex flex-1 flex-col items-center overflow-auto text-center">
        {phase === 'loading' ? (
          <div
            className="flex flex-1 items-center justify-center"
            role="status"
            aria-label="加载中"
          >
            <Loader2 className="size-5 animate-spin text-muted-foreground" />
          </div>
        ) : imageUrl && !imageFailed ? (
          <img
            src={imageUrl}
            alt="扫码加微信，备注「艺爪编程」"
            className="w-full max-w-[480px]"
            onError={() => setFailedImageUrl(imageUrl ?? null)}
          />
        ) : contact?.fallbackText ? (
          <div
            className="mx-auto w-full max-w-[480px] select-text px-8 py-8 text-left"
            style={{ userSelect: 'text', WebkitUserSelect: 'text' }}
          >
            <MarkdownRenderer
              content={contact.fallbackText}
              variant="compact"
              className="text-base leading-8 text-muted-foreground"
            />
          </div>
        ) : (
          <button
            type="button"
            onClick={() => void openLink(HOME_URL)}
            className="mx-auto flex max-w-[480px] items-center gap-2 px-8 py-8 text-sm text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)]"
          >
            <MessageCircle size={16} />
            请访问 code.ezboti.com 联系我们
          </button>
        )}
      </div>
    </PageLayout>
  )
}
