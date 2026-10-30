/**
 * 代码同步 · 添加同步目标（整页覆盖 Sheet）
 *
 * 只收集字段并在提交前校验；覆盖确认与真正的添加请求由父组件负责
 * （避免在整页 Dialog 上再叠一个 Drawer，嵌套模态层会互相 aria-hidden）。
 * 令牌只用于本次添加：不保存、不回显。
 */
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { ArrowLeft } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Button, FormField, Input } from '@/components/ui'
import { PasswordInput } from '@/components/ui/password-input'
import { pushOverlayBackHandler } from '@/navigation/overlay-back'

export interface RepoSyncAddDraft {
  url: string
  username: string
  token: string
}

interface RepoSyncAddSheetProps {
  open: boolean
  /** 添加失败回到表单时的服务端错误。 */
  serverError: string
  onClose: () => void
  onRequestConfirm: (draft: RepoSyncAddDraft) => void
}

function urlHost(value: string): string {
  try {
    return new URL(value.trim()).hostname.toLocaleLowerCase()
  } catch {
    return ''
  }
}

export function RepoSyncAddSheet({
  open,
  serverError,
  onClose,
  onRequestConfirm,
}: RepoSyncAddSheetProps) {
  const [url, setUrl] = useState('')
  const [username, setUsername] = useState('')
  const [token, setToken] = useState('')
  const [errors, setErrors] = useState<{ url?: string; username?: string; token?: string }>({})

  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  // 整页 Sheet 不在 Drawer 包装里，Android 返回键要单独接管。
  useEffect(() => {
    if (!open) return
    return pushOverlayBackHandler(() => onCloseRef.current())
  }, [open])

  function updateUrl(value: string) {
    setUrl(value)
    setErrors((current) => ({ ...current, url: undefined }))
    const host = urlHost(value)
    if (host === 'github.com') {
      setUsername((current) =>
        current.trim() === '' || current === 'x-access-token' ? 'x-access-token' : current,
      )
      return
    }
    if (host !== '') {
      setUsername((current) => (current === 'x-access-token' ? '' : current))
    }
  }

  function updateUsername(value: string) {
    setUsername(value)
    setErrors((current) => ({ ...current, username: undefined }))
  }

  function updateToken(value: string) {
    setToken(value)
    setErrors((current) => ({ ...current, token: undefined }))
  }

  function requestConfirm() {
    const next: { url?: string; username?: string; token?: string } = {}
    if (!url.trim()) next.url = '请填写目标仓库地址'
    if (!username.trim()) next.username = '请填写用户名'
    if (!token.trim()) next.token = '请填写访问令牌'
    setErrors(next)
    if (Object.keys(next).length > 0) return
    onRequestConfirm({ url: url.trim(), username: username.trim(), token: token.trim() })
  }

  return (
    <DialogPrimitive.Root open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-background" />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          className="fixed inset-0 z-50 flex min-h-0 flex-col overflow-hidden bg-background outline-none"
          onPointerDownOutside={(event) => event.preventDefault()}
          onInteractOutside={(event) => event.preventDefault()}
        >
          <header
            className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-3"
            style={{ paddingTop: 'calc(0.75rem + var(--safe-area-top))' }}
          >
            <Button variant="ghost" size="icon" aria-label="返回" onClick={onClose}>
              <ArrowLeft size={20} />
            </Button>
            <DialogPrimitive.Title className="min-w-0 text-scroll text-lg font-bold text-foreground">
              添加同步目标
            </DialogPrimitive.Title>
          </header>

          <form
            className="flex min-h-0 flex-1 flex-col"
            onSubmit={(event) => {
              event.preventDefault()
              requestConfirm()
            }}
          >
            <div className="flex-1 overflow-auto">
              {serverError ? (
                <div
                  role="alert"
                  className="mx-4 mt-3 flex items-start gap-2 rounded-lg bg-destructive/10 px-3 py-2.5 text-sm text-destructive"
                >
                  <span className="mt-0.5 shrink-0">⚠</span>
                  <span>{serverError}</span>
                </div>
              ) : null}

              <FormField label="目标仓库地址" required>
                <Input
                  type="url"
                  value={url}
                  onChange={(event) => updateUrl(event.target.value)}
                  placeholder="https://github.com/you/repo.git"
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  error={errors.url}
                />
                <p className="mt-1.5 text-xs leading-5 text-muted-foreground">
                  只支持 HTTP(S)，目标必须是专用仓，不要在目标仓开发。
                </p>
              </FormField>

              <FormField label="用户名" required>
                <Input
                  type="text"
                  value={username}
                  onChange={(event) => updateUsername(event.target.value)}
                  placeholder="x-access-token"
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  error={errors.username}
                />
                <p className="mt-1.5 text-xs leading-5 text-muted-foreground">
                  GitHub 填任意非空值即可（常用 x-access-token）；GitLab / 其它 Git 平台填账号。
                </p>
              </FormField>

              <PasswordInput
                id="repo-sync-token"
                className="px-4 py-3"
                label="访问令牌"
                required
                value={token}
                onChange={updateToken}
                placeholder="访问令牌"
                error={errors.token}
                autoComplete="new-password"
              />
              <p className="-mt-1 px-4 pb-3 text-xs leading-5 text-muted-foreground">
                添加后不可见；换令牌请删除这条后重新添加。
              </p>

              <p className="px-4 pb-4 text-xs leading-5 text-muted-foreground">
                如果目标是公开仓，所有分支都会公开，之后改为公开也会继续推送。
              </p>
            </div>

            <div
              className="flex shrink-0 gap-2 border-t border-border bg-background px-4 pt-3"
              style={{ paddingBottom: 'calc(0.75rem + var(--safe-area-bottom))' }}
            >
              <Button
                type="button"
                variant="outline"
                size="lg"
                className="flex-1"
                onClick={onClose}
              >
                取消
              </Button>
              <Button type="submit" variant="primary" size="lg" className="flex-1">
                添加同步目标
              </Button>
            </div>
          </form>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
