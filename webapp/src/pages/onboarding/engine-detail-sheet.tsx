/**
 * 引擎详情弹层：账号/模型/来源/接口/地址、失败文案与主/次按钮。只渲染，不取数。
 */
import { RuntimeLogo } from '@/components/runtime-logo'
import { Button } from '@/components/ui/button'
import { Modal } from '@/components/ui/modal'
import { cn } from '@/lib/utils'
import type { SheetState } from './engine-rows'
import { PROTOCOL_LABEL } from './model-config'
import type { Phase } from './use-onboarding-run'

interface EngineDetailSheetProps {
  sheet: SheetState | null
  busy: boolean
  phase: Phase
  failure: string
  failureCode: string | null
  onDismiss: () => void
  onPrimary: () => void
  onConfigure: () => void
}

export function EngineDetailSheet({
  sheet,
  busy,
  phase,
  failure,
  failureCode,
  onDismiss,
  onPrimary,
  onConfigure,
}: EngineDetailSheetProps) {
  return (
    <Modal
      open={sheet !== null}
      onOpenChange={(open) => {
        if (!open && !busy) onDismiss()
      }}
      variant="content"
      busy={busy}
      className="max-w-lg"
      title={
        sheet ? (
          <span className="flex items-center gap-2.5">
            <RuntimeLogo runtimeType={sheet.row.type} className="size-6" />
            {sheet.row.label}
          </span>
        ) : (
          ''
        )
      }
    >
      {sheet && (
        <>
          <div
            className={cn(
              'divide-y divide-border border-t border-border transition-opacity',
              busy ? 'opacity-60' : '',
            )}
          >
            {sheet.loginMode ? (
              <div className="flex items-baseline justify-between gap-4 py-3">
                <span className="shrink-0 text-xs text-muted-foreground">账号</span>
                <span className="min-w-0 text-scroll text-right text-sm text-foreground">
                  未登录
                </span>
              </div>
            ) : (
              <>
                {(sheet.row.type === 'codebuddy' || sheet.row.type === 'antigravity') &&
                  sheet.row.login && (
                    <div className="flex items-baseline justify-between gap-4 py-3">
                      <span className="shrink-0 text-xs text-muted-foreground">账号</span>
                      <span className="min-w-0 text-scroll text-right text-sm text-foreground">
                        {sheet.row.login.state === 'logged-in'
                          ? '已登录' +
                            (sheet.row.login.accountName ? ' · ' + sheet.row.login.accountName : '')
                          : '未登录'}
                      </span>
                    </div>
                  )}
                <div className="flex items-baseline justify-between gap-4 py-3">
                  <span className="shrink-0 text-xs text-muted-foreground">模型</span>
                  <span className="min-w-0 text-scroll text-right text-sm text-foreground">
                    {sheet.detail.modelId || '默认模型'}
                  </span>
                </div>
                <div className="flex items-baseline justify-between gap-4 py-3">
                  <span className="shrink-0 text-xs text-muted-foreground">来源</span>
                  <span className="min-w-0 text-scroll text-right text-sm text-foreground">
                    {sheet.detail.source}
                  </span>
                </div>
                <div className="flex items-baseline justify-between gap-4 py-3">
                  <span className="shrink-0 text-xs text-muted-foreground">接口</span>
                  <span className="min-w-0 text-scroll text-right text-sm text-foreground">
                    {PROTOCOL_LABEL[sheet.detail.modelApi]}
                  </span>
                </div>
                {sheet.detail.baseUrl && (
                  <div className="flex items-baseline justify-between gap-4 py-3">
                    <span className="shrink-0 text-xs text-muted-foreground">地址</span>
                    <span className="min-w-0 text-scroll text-right text-sm text-foreground">
                      {sheet.detail.baseUrl}
                    </span>
                  </div>
                )}
              </>
            )}
          </div>

          {sheet.loginMode && (
            <p className="mt-3 text-sm leading-6 text-muted-foreground">
              {sheet.row.type === 'antigravity'
                ? sheet.row.installed
                  ? '登录 Google 账号后可以使用 Google Antigravity 的内置模型；也可以配置 Gemini API Key 用自己的模型。'
                  : 'Google Antigravity 还没有安装，安装后登录 Google 账号即可使用内置模型；也可以配置 Gemini API Key 用自己的模型。'
                : sheet.row.installed
                  ? '登录后可以使用 CodeBuddy 的内置模型；也可以配置 API Key 用自己的模型。'
                  : 'CodeBuddy 还没有安装，安装后登录即可使用内置模型；也可以配置 API Key 用自己的模型。'}
            </p>
          )}

          {phase === 'error' && failure && (
            <p className="mt-3 text-sm text-destructive">{failure}</p>
          )}

          <Button
            variant="primary"
            size="lg"
            className="mt-5 w-full"
            disabled={busy}
            onClick={onPrimary}
          >
            {sheet.loginMode
              ? phase === 'error'
                ? '重试'
                : phase === 'installing'
                  ? '正在安装…'
                  : sheet.row.installed
                    ? sheet.row.type === 'antigravity'
                      ? '登录 Google Antigravity'
                      : '登录 CodeBuddy'
                    : '安装并登录'
              : phase === 'error' &&
                  sheet.row.type === 'codebuddy' &&
                  failureCode === 'LoginExpired'
                ? '重新登录 CodeBuddy'
                : phase === 'error'
                  ? '重试'
                  : phase === 'installing'
                    ? '正在安装…'
                    : phase === 'checking'
                      ? '正在检测…'
                      : phase === 'creating'
                        ? '正在创建助手…'
                        : phase === 'success'
                          ? '已连接'
                          : '开始使用'}
          </Button>
          {phase === 'installing' && (
            <p className="mt-2 text-center text-xs text-muted-foreground">安装完成后会自动继续</p>
          )}
          {phase === 'success' && (
            <p className="mt-2 text-center text-xs text-muted-foreground">正在创建助手…</p>
          )}
          {((phase === 'detail' || phase === 'error') && !sheet.fromConfig) ||
          (sheet.loginMode && phase !== 'installing') ? (
            <Button variant="outline" size="lg" className="mt-3 w-full" onClick={onConfigure}>
              {sheet.row.type === 'antigravity' ? '配置 Gemini API Key' : '配置 API Key'}
            </Button>
          ) : null}
        </>
      )}
    </Modal>
  )
}
