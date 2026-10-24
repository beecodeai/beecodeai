import { Loader2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button, FormCard, FormField, Input, Textarea } from '@/components/ui'
import { errorText } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'
import { useTeamStore } from '@/services/team-store'
import { useUserStore } from '@/services/user-store'

export function TeamForm() {
  const { id: idParam } = useParams<{ id: string }>()
  const id = idParam === undefined ? undefined : Number(idParam)
  const navigate = useNavigate()
  const addTeam = useTeamStore((state) => state.addTeam)
  const updateTeam = useTeamStore((state) => state.updateTeam)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [ownerUserId, setOwnerUserId] = useState<number | undefined>(undefined)
  const [canGovern, setCanGovern] = useState(false)
  const users = useUserStore((state) => state.users)
  const fetchUsers = useUserStore((state) => state.fetchUsers)
  const [loading, setLoading] = useState(id !== undefined)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (id === undefined) return
    const client = getClient()
    if (!client) return
    let cancelled = false
    void client.team
      .get({ id })
      .then((team) => {
        if (cancelled) return
        setName(team.name)
        setDescription(team.description ?? '')
        setOwnerUserId(team.ownerUserId)
        setCanGovern(team.canGovern)
      })
      .catch((cause) => {
        if (!cancelled) setError(errorText(cause))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    void fetchUsers()
    return () => {
      cancelled = true
    }
  }, [id, fetchUsers])

  async function submit() {
    const normalized = name.trim()
    if (!normalized || saving) return
    setSaving(true)
    setError('')
    try {
      if (id === undefined) {
        const created = await addTeam({
          name: normalized,
          description: description.trim() || null,
        })
        navigate(`/teams/${created.id}`, { replace: true })
      } else {
        await updateTeam(id, {
          name: normalized,
          description: description.trim() || null,
          ...(ownerUserId !== undefined ? { ownerUserId } : {}),
        })
        navigate(`/teams/${id}`, { replace: true })
      }
    } catch (cause) {
      setError(errorText(cause))
      setSaving(false)
    }
  }

  return (
    <PageLayout>
      <PageHeader title={id === undefined ? '创建团队' : '编辑团队'} backButton="/teams" />
      <div className="px-4 py-3">
        {loading ? (
          <div className="flex justify-center py-16">
            <Loader2 className="animate-spin text-muted-foreground" />
          </div>
        ) : (
          <FormCard>
            <FormField label="名称" required>
              <Input
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="例如：beecodeai"
                maxLength={80}
              />
            </FormField>
            <FormField label="描述">
              <Textarea
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="团队用途（可选）"
                autoHeight
              />
            </FormField>
            {id !== undefined && canGovern ? (
              <FormField label="负责人">
                <select
                  value={ownerUserId ?? ''}
                  onChange={(event) => setOwnerUserId(Number(event.target.value))}
                  className="h-11 w-full rounded-[var(--radius)] border border-input bg-background px-3 text-base text-foreground outline-none focus:border-primary"
                >
                  {users
                    .filter((user) => user.status === 'active')
                    .map((user) => (
                      <option key={user.id} value={user.id}>
                        {user.displayName}
                      </option>
                    ))}
                </select>
              </FormField>
            ) : null}
            {error ? <p className="px-4 pb-2 text-sm text-destructive">{error}</p> : null}
            <div className="p-4">
              <Button
                className="w-full"
                size="lg"
                disabled={!name.trim() || saving}
                onClick={() => void submit()}
              >
                {saving ? '保存中…' : '保存'}
              </Button>
            </div>
          </FormCard>
        )}
      </div>
    </PageLayout>
  )
}
