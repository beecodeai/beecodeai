import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { PageFooter } from '@/components/page-footer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button, FormField, Input } from '@/components/ui'
import { useMemoryPoolStore } from '@/services/memory-pool-store'

export function MemoryPoolCreate() {
  const navigate = useNavigate()
  const createPool = useMemoryPoolStore((state) => state.createPool)
  const [name, setName] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    void useMemoryPoolStore.getState().fetchPools()
  }, [])

  async function submit() {
    const value = name.trim()
    if (!value || saving) return
    setSaving(true)
    try {
      const pool = await createPool(value)
      toast.success('记忆池已创建')
      navigate(`/memory-pools/${pool.id}`, { replace: true })
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : '创建失败')
    } finally {
      setSaving(false)
    }
  }

  return (
    <PageLayout>
      <PageHeader title="创建记忆池" backButton="/memory-pools" />
      <div className="flex-1 overflow-auto">
        <div className="mt-2 divide-y divide-border">
          <FormField label="名称" required>
            <Input
              autoFocus
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="例如：前端经验"
              autoComplete="off"
              onKeyDown={(event) => {
                if (event.key === 'Enter' && name.trim() && !saving) void submit()
              }}
            />
          </FormField>
        </div>
        <p className="px-4 py-3 text-xs leading-relaxed text-muted-foreground">
          记忆池存放 Agent 的长期记忆，创建后可将 Agent 绑定到池。
        </p>
      </div>
      <PageFooter>
        <Button
          size="lg"
          className="w-full"
          disabled={!name.trim() || saving}
          onClick={() => void submit()}
        >
          {saving ? '创建中…' : '创建'}
        </Button>
      </PageFooter>
    </PageLayout>
  )
}
