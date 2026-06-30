/**
 * StageSelectorSheet — 阶段选择 Bottom Sheet
 *
 * 点击即选：点击阶段名称立即选中并关闭弹窗。
 */
import { useEffect, useState } from 'react'
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from '@/components/ui/drawer'
import { cn } from '@/lib/utils'
import type { StageConfig } from '@/services/stage-store'

interface StageSelectorSheetProps {
  open: boolean
  stages: StageConfig[]
  currentStage: string | null
  onClose: () => void
  onConfirm: (stageId: string | null) => Promise<void>
}

export function StageSelectorSheet({
  open,
  stages,
  currentStage,
  onClose,
  onConfirm,
}: StageSelectorSheetProps) {
  const [error, setError] = useState('')

  useEffect(() => {
    if (open) {
      setError('')
    }
  }, [open])

  const handleSelect = async (stageId: string | null) => {
    try {
      await onConfirm(stageId)
      onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作失败，请重试')
    }
  }

  const sortedStages = stages.slice().sort((a, b) => a.id.localeCompare(b.id))

  return (
    <Drawer open={open} onOpenChange={(v) => !v && onClose()}>
      <DrawerContent className="min-h-[30vh] max-h-[60vh]">
        <DrawerHeader className="pb-2">
          <DrawerTitle className="text-center">选择阶段</DrawerTitle>
        </DrawerHeader>

        <div className="flex-1 overflow-auto px-4 pb-6">
          {sortedStages.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-12 gap-2 text-muted-foreground">
              <p className="text-sm">还没有阶段</p>
            </div>
          ) : (
            <div className="space-y-2">
              {sortedStages.map((stage) => {
                const isActive = currentStage === stage.id

                return (
                  <button
                    type="button"
                    key={stage.id}
                    onClick={() => handleSelect(stage.id)}
                    className={cn(
                      'w-full flex flex-col gap-0.5 p-3 rounded-xl text-left transition-colors',
                      isActive
                        ? 'bg-primary/10 border border-primary/30'
                        : 'bg-white border border-slate-200 active:bg-slate-50 hover:border-slate-300',
                    )}
                  >
                    <span
                      className={cn(
                        'text-[15px] font-medium',
                        isActive ? 'text-primary' : 'text-foreground',
                      )}
                    >
                      {stage.id}
                    </span>
                    {stage.autoComment && (
                      <p className="text-[12px] text-slate-400 truncate">{stage.autoComment}</p>
                    )}
                  </button>
                )
              })}

              {/* 清除阶段 */}
              <button
                type="button"
                onClick={() => handleSelect(null)}
                className="w-full flex items-center p-3 rounded-xl text-left transition-colors bg-red-50 border border-red-200 active:bg-red-100"
              >
                <span className="text-[15px] text-red-600 font-medium">清除阶段</span>
              </button>
            </div>
          )}

          {error && <p className="text-sm text-destructive mt-3 text-center">{error}</p>}
        </div>
      </DrawerContent>
    </Drawer>
  )
}
