/**
 * CredentialCopy — 复制凭证到其他代码库
 *
 * 独立页面：目标代码库用 PickerModal bottom sheet 选择，提交调用 `credential/copy`
 * （服务端会复制描述、访问说明、环境变量与全部文件）。
 * 之所以不在编辑页的 bottom sheet 里再弹选择器，是为了避免嵌套浮层的定位/关闭问题。
 */

import { ChevronDown, Loader2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { PageFooter } from '@/components/page-footer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { type PickerItem, PickerModal } from '@/components/picker-modal'
import { Button, FormField, Input, Switch } from '@/components/ui'
import { getClient } from '@/services/agent-client'
import { useRepoStore } from '@/services/repo-store'
import { parsePositiveIdParam } from '@/utils/task-id'

export function CredentialCopy() {
  const { id: idParam } = useParams<{ id: string }>()
  const id = parsePositiveIdParam(idParam)
  const navigate = useNavigate()
  const repos = useRepoStore((state) => state.repos)
  const fetchRepos = useRepoStore((state) => state.fetchRepos)

  const [sourceRepoId, setSourceRepoId] = useState<number | null>(null)
  const [targetRepoId, setTargetRepoId] = useState<number | null>(null)
  const [name, setName] = useState('')
  const [autoMaterialize, setAutoMaterialize] = useState(false)
  const [repoPickerOpen, setRepoPickerOpen] = useState(false)
  const [loading, setLoading] = useState(true)
  const [copying, setCopying] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    void fetchRepos()
  }, [fetchRepos])

  useEffect(() => {
    if (!id) return
    const client = getClient()
    if (!client) return
    setLoading(true)
    client.credential
      .get({ id })
      .then((detail) => {
        setSourceRepoId(detail.repoId)
        setName(`${detail.name} (副本)`)
      })
      .catch((cause: Error) => {
        setError(cause.message || '加载凭证失败')
      })
      .finally(() => {
        setLoading(false)
      })
  }, [id])

  const activeRepos = repos.filter((repo) => repo.deletedAt === null)
  const targetRepo = activeRepos.find((repo) => repo.id === targetRepoId)

  async function handleCopy() {
    if (!id || targetRepoId === null || !name.trim()) return
    const client = getClient()
    if (!client) return
    setError('')
    setCopying(true)
    try {
      await client.credential.copy({
        id,
        repoId: targetRepoId,
        name: name.trim(),
        autoMaterialize,
      })
      toast.success('凭证已复制')
      navigate(`/repos/${targetRepoId}/credentials`, { replace: true })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '复制失败')
      setCopying(false)
    }
  }

  if (!id) {
    return (
      <PageLayout>
        <PageHeader title="复制凭证" backButton />
        <div className="flex flex-1 items-center justify-center px-6">
          <p className="text-sm text-muted-foreground">凭证不存在</p>
        </div>
      </PageLayout>
    )
  }

  return (
    <PageLayout>
      <PageHeader title="复制凭证" backButton />

      <div className="flex-1 overflow-auto">
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground">
            <Loader2 size={16} className="animate-spin" />
            加载中…
          </div>
        ) : (
          <div className="mt-2 divide-y divide-border">
            <FormField label="目标代码库" required>
              <button
                type="button"
                onClick={() => setRepoPickerOpen(true)}
                disabled={copying}
                className="flex w-full items-center justify-between gap-2 rounded-lg border border-border bg-background px-3 py-2.5 text-left text-[15px] leading-[22px] disabled:opacity-50"
              >
                <span className={targetRepo ? 'text-foreground' : 'text-muted-foreground'}>
                  {targetRepo ? targetRepo.name : '请选择代码库'}
                </span>
                <ChevronDown size={16} className="shrink-0 text-muted-foreground" />
              </button>
            </FormField>

            <FormField label="新名称" required>
              <Input
                type="text"
                value={name}
                onChange={(event) => setName(event.target.value)}
                disabled={copying}
              />
            </FormField>

            <FormField label="任务启动时自动带上该凭证">
              <div className="flex items-center gap-3">
                <Switch
                  checked={autoMaterialize}
                  onCheckedChange={setAutoMaterialize}
                  disabled={copying}
                />
                <span className="text-sm text-muted-foreground">
                  开启后，目标代码库的任务启动时会自动带上该凭证。
                </span>
              </div>
            </FormField>
          </div>
        )}
      </div>

      <PickerModal
        visible={repoPickerOpen}
        title="选择代码库"
        items={activeRepos.map(
          (repo) =>
            ({
              id: repo.id,
              label: repo.name,
              disabled: repo.id === sourceRepoId,
              disabledDescription: '当前代码库',
            }) satisfies PickerItem,
        )}
        selectedId={targetRepoId}
        onSelect={(item) => {
          if (typeof item.id === 'number') setTargetRepoId(item.id)
        }}
        onClose={() => setRepoPickerOpen(false)}
      />

      <PageFooter>
        {error && (
          <div className="mb-3 flex items-start gap-2 rounded-lg bg-destructive/10 px-3 py-2.5 text-sm text-destructive">
            <span className="mt-0.5 shrink-0">⚠</span>
            <span>{error}</span>
          </div>
        )}
        <Button
          variant="primary"
          size="lg"
          className="w-full"
          onClick={() => void handleCopy()}
          disabled={copying || loading || targetRepoId === null || !name.trim()}
        >
          {copying && <Loader2 size={16} className="mr-1.5 animate-spin" />}
          {copying ? '复制中…' : '复制'}
        </Button>
      </PageFooter>
    </PageLayout>
  )
}
