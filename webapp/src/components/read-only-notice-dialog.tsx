import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Modal } from '@/components/ui/modal'
import { useReadOnlyNoticeStore } from '@/services/read-only-notice-store'

/**
 * 只读演示账号的操作提示。
 *
 * 文案固定（不配置）；二维码 URL 由部署配置 BEECODEAI_SERVER_READONLY_QR_URL 提供，
 * 未配置时只保留解释 +「好的」，不出现二维码和加微信引导。
 */
export function ReadOnlyNoticeDialog() {
  const open = useReadOnlyNoticeStore((state) => state.open)
  const qrImageUrl = useReadOnlyNoticeStore((state) => state.qrImageUrl)
  const close = useReadOnlyNoticeStore((state) => state.close)
  const [qrFailed, setQrFailed] = useState(false)
  const showQr = qrImageUrl !== null && !qrFailed

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          close()
          setQrFailed(false)
        }
      }}
      variant="confirm"
      title="这是只读演示账号"
      description="只能浏览，不能发评论、建任务或修改。"
      className="max-w-[326px]"
      bodyClassName="px-6 pt-0 text-center"
      footer={
        <Button className="w-full" onClick={close}>
          好的
        </Button>
      }
    >
      {showQr && (
        <div className="mt-2">
          <p className="text-[15px] font-bold text-foreground">想用自己的任务试一试？</p>
          <p className="mt-1.5 text-[13px] leading-relaxed text-muted-foreground">
            扫码加微信，备注「艺爪编程」
            <br />
            免费领取一个试用账号。
          </p>
          <img
            src={qrImageUrl}
            alt="微信二维码"
            className="mx-auto mt-3.5 h-[150px] w-[150px] rounded-xl border border-border object-contain"
            onError={() => setQrFailed(true)}
          />
          <p className="mt-1.5 text-[11.5px] text-muted-foreground/70">微信扫一扫</p>
        </div>
      )}
    </Modal>
  )
}
