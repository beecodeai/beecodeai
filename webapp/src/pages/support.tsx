import { Loader2 } from 'lucide-react'
import { useState } from 'react'
import { MarkdownRenderer } from '@/components/markdown/markdown-renderer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { useCloudConfig } from '@/services/cloud-config'

/** 云端未配置/不可达、也没有下发兜底时的内置兜底。 */
const FALLBACK_TEXT = '请访问 https://code.ezboti.com 联系开发者，备注「艺爪编程」。'

export function SupportPage() {
  const { manifest, status } = useCloudConfig()
  const contact = manifest?.contact
  const sourceImageUrl = contact?.imageUrl
  const imageUrl =
    sourceImageUrl && /^https?:\/\//i.test(sourceImageUrl) ? sourceImageUrl : undefined
  const [failedImageUrl, setFailedImageUrl] = useState<string | null>(null)
  const imageFailed = failedImageUrl !== null && failedImageUrl === imageUrl
  const contactFallbackText = contact?.fallbackText?.trim()
  const fallbackText = contactFallbackText || FALLBACK_TEXT

  return (
    <PageLayout className="bg-background">
      <PageHeader title="联系开发者" backButton fallbackPath="/help" />
      <div className="flex flex-1 flex-col items-center overflow-auto text-center">
        {status === 'loading' ? (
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
        ) : (
          <div
            className="mx-auto w-full max-w-[480px] select-text px-8 py-8 text-left"
            style={{ userSelect: 'text', WebkitUserSelect: 'text' }}
          >
            <MarkdownRenderer
              content={fallbackText}
              variant="compact"
              className="text-base leading-8 text-muted-foreground"
            />
          </div>
        )}
      </div>
    </PageLayout>
  )
}
