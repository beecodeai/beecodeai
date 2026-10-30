/**
 * 任务内记忆弹层：点评论 / 附件里的 mention://memory 后，不离开任务页看记忆。
 *
 * 只读：正文、理论内涵、历史背景、来源、所属记忆；删除 / 恢复与强化 / 遗忘列表
 * 留在完整页。底部入口固定保留（加载成功后），先关弹层再跳转。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui'
import type { MemoryGetResult } from '@/lib/schemas/memories-api'
import { getClient } from '@/services/agent-client'
import {
  MemoryBackgroundCard,
  MemoryBodyCard,
  MemoryDeletedNotice,
  MemoryParentCard,
  MemorySourceCard,
  memoryDisplayState,
  memoryLoadErrorText,
} from './memory-entry'
import { memoryKindTitle } from './presentation'

export function MemorySheet({
  memoryId,
  onClose,
}: {
  memoryId: number | null
  onClose: () => void
}) {
  const navigate = useNavigate()
  const [result, setResult] = useState<MemoryGetResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const requestRef = useRef(0)

  const load = useCallback(async () => {
    if (memoryId === null) {
      setLoading(false)
      setError('')
      return
    }
    const client = getClient()
    if (!client) {
      setResult(null)
      setLoading(false)
      setError('未连接服务器')
      return
    }
    const requestId = requestRef.current + 1
    requestRef.current = requestId
    setLoading(true)
    setError('')
    setResult(null)
    try {
      const next = await client.memory.get(memoryId)
      if (requestRef.current !== requestId) return
      setResult(next)
      setLoading(false)
    } catch (cause) {
      if (requestRef.current !== requestId) return
      setResult(null)
      setError(memoryLoadErrorText(cause))
      setLoading(false)
    }
  }, [memoryId])

  useEffect(() => {
    void load()
    return () => {
      requestRef.current += 1
    }
  }, [load])

  const entry = result?.entry
  const display = result ? memoryDisplayState(result) : null
  const title = memoryKindTitle(entry?.kind ?? 'quote')
  const footerLabel = entry?.kind === 'quote' ? '查看完整记忆' : '查看完整记录'
  const closeThen = (action: () => void) => {
    onClose()
    action()
  }
  const openMemory = (id: number) => closeThen(() => navigate(`/memories/${id}`))
  const openTask = (taskId: number) => closeThen(() => navigate(`/home/tasks/${taskId}`))
  const openFull = () => {
    if (entry) closeThen(() => navigate(`/memories/${entry.id}`))
  }

  return (
    <Drawer
      open={memoryId !== null}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DrawerContent className="max-h-[85vh]">
        <DrawerHeader className="pb-3 text-center sm:text-center">
          <DrawerTitle>{title}</DrawerTitle>
          <DrawerDescription className="sr-only">记忆详情</DrawerDescription>
        </DrawerHeader>
        <div className="min-h-0 flex-1 overflow-y-auto bg-[#f4f5f7] px-4 py-4">
          {loading ? (
            <div className="space-y-3" aria-busy="true">
              {[0, 1, 2].map((index) => (
                <div
                  key={index}
                  className="h-24 animate-pulse rounded-xl border border-border bg-background"
                />
              ))}
            </div>
          ) : error ? (
            <div className="flex min-h-[30vh] flex-col items-center justify-center gap-4 px-6 text-center">
              <p className="text-sm text-muted-foreground">{error}</p>
              <Button variant="outline" size="sm" onClick={() => void load()}>
                重试
              </Button>
            </div>
          ) : result && entry && display ? (
            <div className="space-y-3">
              {display.kind === 'normal' && (
                <>
                  {entry.kind !== 'quote' && (
                    <MemoryParentCard
                      result={result}
                      summaryMax={14}
                      onClick={() => result.parent && openMemory(result.parent.id)}
                    />
                  )}
                  <MemoryBodyCard entry={entry} />
                  <MemoryBackgroundCard background={entry.background} />
                  <MemorySourceCard source={result.source} onTaskClick={openTask} />
                </>
              )}
              {display.kind === 'parent-unavailable' && (
                <>
                  <MemoryParentCard
                    result={result}
                    summaryMax={14}
                    onClick={() => result.parent && openMemory(result.parent.id)}
                  />
                  <MemoryBodyCard entry={entry} />
                  <MemoryBackgroundCard background={entry.background} />
                  <MemorySourceCard source={result.source} onTaskClick={openTask} />
                  <MemoryDeletedNotice notice={display.notice} />
                </>
              )}
              {display.kind === 'deleted' && (
                <>
                  {entry.kind === 'reinforce' && (
                    <MemoryParentCard
                      result={result}
                      summaryMax={14}
                      onClick={() => result.parent && openMemory(result.parent.id)}
                    />
                  )}
                  <MemoryBodyCard entry={entry} />
                  <MemoryBackgroundCard background={entry.background} />
                  <MemorySourceCard source={result.source} onTaskClick={openTask} />
                  <MemoryDeletedNotice notice={display.notice} />
                </>
              )}
              {display.kind === 'deleted-hidden' && (
                <div className="flex min-h-[30vh] items-center justify-center px-6">
                  <p className="text-sm text-muted-foreground">这条记忆已删除</p>
                </div>
              )}
            </div>
          ) : null}
        </div>
        {result && entry && display && !loading && !error && (
          <div className="shrink-0 border-t border-border bg-background px-4 py-2">
            <Button variant="ghost" size="lg" className="w-full text-primary" onClick={openFull}>
              {footerLabel}
            </Button>
          </div>
        )}
      </DrawerContent>
    </Drawer>
  )
}
