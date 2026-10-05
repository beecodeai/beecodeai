import { Lock } from 'lucide-react'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'

/**
 * 超管专属页面的统一无权限页。
 * 页面组件自己判 isSuperAdmin，直接访问或接口返回 PermissionDenied 都渲染这里。
 */
export function PermissionDeniedPage({ title, hint }: { title: string; hint?: string }) {
  return (
    <PageLayout>
      <PageHeader title={title} backButton="/home?tab=profile" />
      <PermissionDeniedBody title={title} hint={hint} />
    </PageLayout>
  )
}

export function PermissionDeniedBody({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
      <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-muted text-muted-foreground">
        <Lock size={28} />
      </div>
      <p className="text-sm font-semibold text-foreground">你没有权限查看{title}</p>
      <p className="text-xs text-muted-foreground">{hint ?? `${title}仅超级管理员可查看`}</p>
    </div>
  )
}
