import { Copy } from 'lucide-react'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui'
import { useClipboard } from '@/hooks/use-clipboard'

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
  // 两个按钮各用一个实例，复制反馈互不干扰。
  const codeClipboard = useClipboard()
  const urlClipboard = useClipboard()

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
            <div
              data-vaul-no-drag
              className="selectable-text rounded-lg bg-muted p-4 text-center font-mono text-xl tracking-wider"
            >
              {result.code}
            </div>
            <div
              data-vaul-no-drag
              className="selectable-text break-all rounded-lg bg-muted p-3 text-sm"
            >
              {result.url}
            </div>
            <div className="text-sm text-muted-foreground">
              有效期至 {new Date(result.expiresAt).toLocaleString()}
            </div>
          </div>
        )}
        <DrawerFooter>
          {result && (
            <>
              <Button variant="outline" onClick={() => void codeClipboard.copy(result.code)}>
                <Copy size={16} className="mr-2" />
                {codeClipboard.copied
                  ? '已复制'
                  : result.kind === 'invite'
                    ? '复制邀请码'
                    : '复制重置码'}
              </Button>
              <Button variant="outline" onClick={() => void urlClipboard.copy(result.url)}>
                <Copy size={16} className="mr-2" />
                {urlClipboard.copied ? '已复制' : '复制 Web 链接'}
              </Button>
            </>
          )}
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  )
}
