/**
 * 电脑页面加载门
 *
 * 详情页与资源监控页共用的收口：中心事实加载中 / 不存在 /
 * 删除通知的展示逻辑只写一遍；computer 非空后才渲染子内容，
 * 并以收窄后的视图（computerId/computer 必为值）传给子组件。
 */

import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import type { Computer } from '@/lib/schemas/computers-api'
import type { ComputerDetailController } from './detail-data'

/** computer 非空时的页面视图：id 与实体收窄为必填 */
export interface ComputerReadyView extends ComputerDetailController {
  computerId: number
  computer: Computer
}

export function ComputerPageGate({
  controller,
  backTarget,
  title,
  children,
}: {
  controller: ComputerDetailController
  backTarget: string
  /** 覆盖 Header 标题；默认用电脑名称 */
  title?: string
  children: (view: ComputerReadyView) => React.ReactNode
}) {
  const { computer } = controller

  if (computer === null && controller.centralLoading) {
    return (
      <PageLayout>
        <PageHeader title={title ?? '电脑'} backButton={backTarget} />
        <p className="p-4 text-sm text-muted-foreground">正在读取中心信息…</p>
      </PageLayout>
    )
  }

  if (computer === null) {
    return (
      <PageLayout>
        <PageHeader title={title ?? '电脑'} backButton={backTarget} />
        <div className="space-y-3 p-4">
          <p>{controller.centralError ?? '电脑不存在'}</p>
          <Button variant="outline" onClick={controller.retryCentral}>
            重试
          </Button>
        </div>
      </PageLayout>
    )
  }

  const view: ComputerReadyView = { ...controller, computerId: computer.id, computer }

  return (
    <PageLayout>
      <PageHeader title={title ?? computer.name} backButton={backTarget} />
      {(controller.deletedCommitted || controller.mutationError || controller.deleted) && (
        <div className="space-y-2 px-4 pt-3">
          {controller.deletedCommitted && (
            <div className="rounded-lg bg-emerald-500/10 p-3 text-sm text-emerald-700">
              删除已提交
            </div>
          )}
          {controller.mutationError && (
            <div className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive">
              {controller.mutationError}
            </div>
          )}
          {controller.deleted && <div className="rounded-lg bg-muted p-3 text-sm">已删除</div>}
        </div>
      )}
      {children(view)}
    </PageLayout>
  )
}
