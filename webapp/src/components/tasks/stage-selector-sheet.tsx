/**
 * StageSelectorSheet — 阶段选择 Bottom Sheet
 *
 * 单选模式：点击选中，再次点击取消。
 * 底部确认按钮，包含"清除阶段"选项。
 */
import { useEffect, useState } from 'react'
import { Button } from '@/components/ui'
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from '@/components/ui/drawer'
import { getStageColor } from '@/lib/stage-color'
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
  const [selected, setSelected] = useState<string | null>(currentStage)
  const [confirming, setConfirming] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (open) {
      setSelected(currentStage)
      setError('')
    }
  }, [open, currentStage])

  const handleSelect = (stageId: string) => {
    setSelected((prev) => (prev === stageId ? null : stageId))
  }

  const handleConfirm = async () => {
    setConfirming(true)
    setError('')
    try {
      await onConfirm(selected)
      onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作失败，请重试')
    } finally {
      setConfirming(false)
    }
  }

  const sortedStages = stages.slice().sort((a, b) => a.id.localeCompare(b.id))

  return (
    <Drawer open={open} onOpenChange={(v) => !v && onClose()}>
      <DrawerContent className="min-h-[40vh] max-h-[70vh]">
        <DrawerHeader className="pb-2">
          <DrawerTitle className="text-center">选择阶段</DrawerTitle>
        </DrawerHeader>

        <div className="flex-1 overflow-auto px-4 pb-4">
          {sortedStages.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-12 gap-2 text-muted-foreground">
              <p className="text-sm">还没有阶段</p>
            </div>
          ) : (
            <div className="space-y-1">
              {sortedStages.map((stage) => {
                const isSelected = selected === stage.id
                const color = getStageColor(stage.id)

                return (
                  <button
                    type="button"
                    key={stage.id}
                    onClick={() => handleSelect(stage.id)}
                    className={cn(
                      'w-full flex items-center gap-3 p-3 rounded-xl text-left transition-colors',
                      isSelected
                        ? 'bg-primary/10 border border-primary/30'
                        : 'bg-white border border-slate-100 active:bg-slate-50',
                    )}
                  >
                    {/* Radio 样式 */}
                    <div
                      className={cn(
                        'w-5 h-5 rounded-full border-2 flex items-center justify-center shrink-0 transition-colors',
                        isSelected ? 'border-primary' : 'border-slate-300',
                      )}
                    >
                      {isSelected && <div className="w-2.5 h-2.5 rounded-full bg-primary" />}
                    </div>

                    {/* 颜色圆点 */}
                    <div
                      className="w-3 h-3 rounded-full shrink-0"
                      style={{ backgroundColor: color }}
                    />

                    {/* 名称 */}
                    <div className="flex-1 min-w-0">
                      <span className="text-[15px] text-foreground">{stage.id}</span>
                      {stage.autoComment && (
                        <p className="text-[12px] text-slate-400 truncate mt-0.5">
                          {stage.autoComment.slice(0, 80)}
                        </p>
                      )}
                    </div>
                  </button>
                )
              })}

              {/* 分割线 */}
              <div className="border-t border-slate-100 my-2" />

              {/* 清除阶段 */}
              <button
                type="button"
                onClick={() => setSelected(null)}
                className={cn(
                  'w-full flex items-center gap-3 p-3 rounded-xl text-left transition-colors',
                  selected === null
                    ? 'bg-primary/10 border border-primary/30'
                    : 'bg-white border border-slate-100 active:bg-slate-50',
                )}
              >
                <div
                  className={cn(
                    'w-5 h-5 rounded-full border-2 flex items-center justify-center shrink-0 transition-colors',
                    selected === null ? 'border-primary' : 'border-slate-300',
                  )}
                >
                  {selected === null && <div className="w-2.5 h-2.5 rounded-full bg-primary" />}
                </div>
                <span className="text-[15px] text-muted-foreground">清除阶段</span>
              </button>
            </div>
          )}

          {error && <p className="text-sm text-destructive mt-3 text-center">{error}</p>}
        </div>

        {/* 确认按钮 */}
        <div className="px-4 pb-6 pt-2">
          <Button
            variant="primary"
            className="w-full"
            onClick={handleConfirm}
            disabled={confirming}
          >
            {confirming ? '提交中...' : '确认'}
          </Button>
        </div>
      </DrawerContent>
    </Drawer>
  )
}
