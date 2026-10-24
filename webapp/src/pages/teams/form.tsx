import { useState } from 'react'
import { useNavigate } from 'react-router'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button, FormCard, FormField, Input, Textarea } from '@/components/ui'
import { errorText } from '@/lib/sdk'
import { useTeamStore } from '@/services/team-store'

export function TeamForm() {
  const navigate = useNavigate()
  const addTeam = useTeamStore((state) => state.addTeam)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  async function submit() {
    const normalized = name.trim()
    if (!normalized || saving) return
    setSaving(true)
    setError('')
    try {
      const created = await addTeam({
        name: normalized,
        description: description.trim() || null,
      })
      navigate('/teams/' + String(created.id), { replace: true })
    } catch (cause) {
      setError(errorText(cause))
      setSaving(false)
    }
  }

  return (
    <PageLayout>
      <PageHeader title="创建团队" backButton="/teams" />
      <div className="px-4 py-3">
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
          {error ? <p className="px-4 pb-2 text-sm text-destructive">{error}</p> : null}
          <div className="p-4">
            <Button
              className="w-full"
              size="lg"
              disabled={!name.trim() || saving}
              onClick={() => void submit()}
            >
              {saving ? '创建中…' : '创建团队'}
            </Button>
          </div>
        </FormCard>
      </div>
    </PageLayout>
  )
}
