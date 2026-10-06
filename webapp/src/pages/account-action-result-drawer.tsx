import { Copy } from 'lucide-react'
import { toast } from 'sonner'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui'

export interface AccountActionResult {
  email: string
  code: string
  url: string
  expiresAt: number
  kind: 'invite' | 'reset'
}

/** 邀请码 / 重置码结果弹层；用户列表页与用户详情页共用。 */
export function AccountActionResultDrawer({
  result,
  onClose,
}: {
  result: AccountActionResult | null
  onClose: () => void
}) {
  return (
    <Drawer open={result !== null} onOpenChange={(open) => !open && onClose()}>
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>{result?.kind === 'invite' ? '邀请已创建' : '重置码已创建'}</DrawerTitle>
          <DrawerDescription className="mt-2">
            {result?.email}
            <br />
            关闭后不再显示，只能重新生成。
          </DrawerDescription>
        </DrawerHeader>
        {result && (
          <div className="space-y-3 px-4 py-4">
            <div className="rounded-lg bg-muted p-4 text-center font-mono text-xl tracking-wider">
              {result.code}
            </div>
            <div className="break-all rounded-lg bg-muted p-3 text-sm">{result.url}</div>
            <div className="text-sm text-muted-foreground">
              有效期至 {new Date(result.expiresAt).toLocaleString()}
            </div>
          </div>
        )}
        <DrawerFooter>
          {result && (
            <>
              <Button
                variant="outline"
                onClick={() =>
                  void navigator.clipboard
                    .writeText(result.code)
                    .then(() =>
                      toast.success(result.kind === 'invite' ? '邀请码已复制' : '重置码已复制'),
                    )
                }
              >
                <Copy size={16} className="mr-2" />
                {result.kind === 'invite' ? '复制邀请码' : '复制重置码'}
              </Button>
              <Button
                variant="outline"
                onClick={() =>
                  void navigator.clipboard
                    .writeText(result.url)
                    .then(() => toast.success('Web 链接已复制'))
                }
              >
                <Copy size={16} className="mr-2" />
                复制 Web 链接
              </Button>
            </>
          )}
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  )
}
