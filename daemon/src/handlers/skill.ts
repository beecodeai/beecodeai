import { z } from 'zod'
import { parseInbound } from '../api-helpers'
import type { BinaryResult } from '../binary-result'
import { RpcError } from '../rpc'
import { listSkills, readSkill, SKILLS_ROOT } from '../services/skill-service'

const name = z.string().min(1).max(200)
export async function handleSkillList(_ctx: unknown, raw: unknown) {
  parseInbound('daemon/skill/list', z.object({}).strict(), raw)
  return { items: await listSkills() }
}
export async function handleSkillRead(_ctx: unknown, raw: unknown): Promise<BinaryResult> {
  const params = parseInbound('daemon/skill/read', z.object({ skillName: name }).strict(), raw)
  try {
    return { kind: 'binary', ...(await readSkill(SKILLS_ROOT, params.skillName)) }
  } catch (error) {
    const code =
      error instanceof Error && error.message === 'SkillInvalidPath'
        ? 'InvalidParams'
        : 'SkillReadFailed'
    throw new RpcError(
      code,
      code === 'InvalidParams' ? 'Invalid Skill name' : 'Skill.md cannot be read',
    )
  }
}
