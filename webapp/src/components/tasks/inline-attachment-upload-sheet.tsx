/**
 * 内联附件的上传详情层（输入区里点上传中 / 失败的占位打开）。
 *
 * 节点上只有状态，操作全在这里：上传中显示进度 + 取消上传；失败显示原始错误 +
 * 重新上传 / 移除。和大文件的抽屉同一套形态：关掉不停上传，只有点按钮才中止。
 *
 * 兜底：撤销 / 重做把旧的「上传中」节点恢复回来时，那张图的请求早就中止、File 也释放了
 * （登记表里没有这一项）。这时仍要能打开一个说明 + 移除的层，否则这个红卡只能靠退格删。
 */
import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Modal } from '@/components/ui/modal'
import { formatBytes } from '@/utils/format-bytes'
import {
  cancelInlineUpload,
  type InlineUploadEntry,
  type InlineUploadSnapshot,
  readInlineGroup,
  removeInlineEntry,
  retryInlineUpload,
  subscribeInlineGroup,
} from './inline-attachment-upload-store.js'

function percentOf(entry: InlineUploadEntry): number {
  if (entry.size <= 0) return 0
  return Math.min(100, Math.max(0, Math.floor((entry.loaded / entry.size) * 100)))
}

export function InlineAttachmentUploadSheet({
  groupKey,
  entryKey,
  nodeName,
  onRemoveNode,
  onClose,
}: {
  groupKey: string
  entryKey: string | null
  /** 节点上的文件名：登记表里没有这一项时用它兜底 */
  nodeName?: string
  /** 登记表里没有这一项时，「移除」直接删节点 */
  onRemoveNode?: () => void
  onClose: () => void
}) {
  const [entry, setEntry] = useState<InlineUploadEntry | null>(null)
  // 关闭时 entryKey 立刻变 null；保留最后一次的内容，抽屉才能带着内容播完收起动画。
  const lastTargetRef = useRef<{ key: string; name?: string } | null>(null)
  if (entryKey) lastTargetRef.current = { key: entryKey, name: nodeName }
  const shownTarget = entryKey ? { key: entryKey, name: nodeName } : lastTargetRef.current
  const open = entryKey !== null

  useEffect(() => {
    if (!entryKey) return
    const sync = (snapshot: InlineUploadSnapshot) => {
      setEntry(snapshot.entries.find((item) => item.key === entryKey) ?? null)
    }
    sync(readInlineGroup(groupKey))
    return subscribeInlineGroup(groupKey, () => sync(readInlineGroup(groupKey)))
  }, [entryKey, groupKey])

  if (!shownTarget) return null

  // 登记表里没有这一项（File 已释放）：只给说明 + 移除
  if (!entry) {
    if (!shownTarget.name) return null
    return (
      <Modal
        open={open}
        onOpenChange={(next) => {
          if (!next) onClose()
        }}
        variant="content"
        title="上传附件"
        bodyClassName="px-6 pt-4 pb-6"
        footer={
          <Button
            variant="secondary"
            size="lg"
            onClick={() => {
              onRemoveNode?.()
              onClose()
            }}
          >
            移除
          </Button>
        }
      >
        <div className="rounded-lg bg-[#F8F8F8] px-3 py-2.5">
          <div className="break-all text-[13px] leading-5 text-[#1f2937]">{shownTarget.name}</div>
          <div className="mt-1 text-[12px] leading-5 text-[#667085]">
            这次上传已经结束（撤销后恢复的占位），文件不在了，需要重新添加。
          </div>
        </div>
      </Modal>
    )
  }

  const uploading = entry.status === 'uploading'
  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose()
      }}
      variant="content"
      title="上传附件"
      bodyClassName="px-6 pt-4 pb-6"
      footer={
        uploading ? (
          <Button
            variant="secondary"
            size="lg"
            onClick={() => {
              cancelInlineUpload(groupKey, entry.key)
              onClose()
            }}
          >
            取消上传
          </Button>
        ) : (
          <>
            <Button
              size="lg"
              onClick={() => {
                retryInlineUpload(groupKey, entry.key)
                onClose()
              }}
            >
              重新上传
            </Button>
            <Button
              variant="secondary"
              size="lg"
              onClick={() => {
                removeInlineEntry(groupKey, entry.key)
                onClose()
              }}
            >
              移除
            </Button>
          </>
        )
      }
    >
      <div className="rounded-lg bg-[#F8F8F8] px-3 py-2.5">
        <div className="break-all text-[13px] leading-5 text-[#1f2937]">{entry.name}</div>
        <div className="mt-0.5 text-[12px] leading-5 text-[#667085]">{formatBytes(entry.size)}</div>
        {uploading ? (
          <div className="mt-1 text-[12px] leading-5 text-[#667085]">
            已上传 {formatBytes(entry.loaded)} / {formatBytes(entry.size)}
          </div>
        ) : (
          <div className="mt-1 break-all text-[12px] leading-5 text-[#9f2d24]">
            上传失败：{entry.error ?? '未知错误'}
          </div>
        )}
      </div>

      {uploading && (
        <div className="mt-3 h-1 overflow-hidden rounded bg-[#eef1f4]">
          <div className="h-full rounded bg-[#1976d2]" style={{ width: `${percentOf(entry)}%` }} />
        </div>
      )}
    </Modal>
  )
}
