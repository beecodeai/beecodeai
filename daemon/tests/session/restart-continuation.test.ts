import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  SessionMessageReader,
  SessionMessageWriter,
} from '../../src/session/message-store/sqlite-store'
import {
  shouldContinueFromFacts,
  shouldRecoverResourceKillFromFacts,
} from '../../src/session/restart-continuation'

const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

type Fact = Record<string, unknown>
type RawEntry = {
  rawContentType: string
  rawContent: unknown
  normalizedNotice?: string
}
type Entry = Fact | RawEntry

async function decide(
  facts: Entry[],
  classify: typeof shouldContinueFromFacts = shouldContinueFromFacts,
): Promise<boolean> {
  const dir = await mkdtemp(join(tmpdir(), 'restart-continuation-'))
  dirs.push(dir)
  const path = join(dir, 'store.sqlite')
  const writer = new SessionMessageWriter(1, path)
  for (const fact of facts) {
    const isRaw = 'rawContentType' in fact
    const normalized =
      isRaw && fact.normalizedNotice
        ? [
            {
              runtimeType: 'test',
              kind: 'normalized' as const,
              contentType: 'SessionTerminated' as const,
              refSeq: null,
              content: JSON.stringify({
                reason: 'closed',
                closeCause: 'resource_killed',
                notice: fact.normalizedNotice,
              }),
            },
          ]
        : []
    writer.append(
      {
        runtimeType: 'test',
        kind: 'raw',
        contentType: isRaw ? fact.rawContentType : 'control_fact',
        refSeq: null,
        content: JSON.stringify(isRaw ? fact.rawContent : fact),
      },
      normalized,
    )
  }
  writer.close()
  const reader = new SessionMessageReader(1, path)
  try {
    return classify(reader.listAfterUnbounded(0))
  } finally {
    reader.close()
  }
}

const started = { type: 'TurnStarted', turnId: 1 }
const consumed = { type: 'InputConsumed', inputId: 'evt:1' }
const completed = { type: 'TurnEnded', outcome: 'completed', turnId: 1 }
const interrupted = { type: 'TurnEnded', outcome: 'completed', turnId: 1, interrupted: true }
function terminated(reason: string, closeCause?: string, status?: string): Fact {
  return {
    type: 'SessionTerminated',
    reason,
    ...(closeCause === undefined
      ? {}
      : { closeInfo: { closeCause, ...(status === undefined ? {} : { status }) } }),
  }
}

describe('shouldContinueFromFacts', () => {
  // 旧 Daemon 写进 Message Store 的是横线值；归一后按 turn_running 处理，仍要续跑。
  it('legacy graceful-turn-running -> continue after normalization', async () => {
    expect(
      await decide([
        started,
        consumed,
        interrupted,
        terminated('closed', 'daemon_shutdown', 'turn-running'),
      ]),
    ).toBe(true)
  })
  it('graceful-turn_running -> continue', async () => {
    expect(
      await decide([
        started,
        consumed,
        interrupted,
        terminated('closed', 'daemon_shutdown', 'turn_running'),
      ]),
    ).toBe(true)
  })
  it('graceful-preparing-input (qwencode window) -> continue', async () => {
    expect(await decide([consumed, terminated('closed', 'daemon_shutdown', 'preparing')])).toBe(
      true,
    )
  })
  it('graceful-preparing-noinput -> no', async () => {
    expect(await decide([terminated('closed', 'daemon_shutdown', 'preparing')])).toBe(false)
  })
  it('graceful-completed -> no', async () => {
    expect(
      await decide([started, consumed, completed, terminated('closed', 'daemon_shutdown', 'idle')]),
    ).toBe(false)
  })
  it('user-interrupt-idle -> no', async () => {
    expect(
      await decide([started, consumed, interrupted, terminated('closed', 'manual', 'idle')]),
    ).toBe(false)
  })
  it('hard-crash (no terminal) -> continue', async () => {
    expect(await decide([started, consumed])).toBe(true)
  })
  it('worker-dead -> no', async () => {
    expect(await decide([started, consumed, completed, terminated('dead')])).toBe(false)
  })
  it('user-close -> no', async () => {
    expect(
      await decide([started, interrupted, terminated('closed', 'manual', 'turn-running')]),
    ).toBe(false)
  })
  it('idle-timeout -> no', async () => {
    expect(await decide([terminated('closed', 'idle_timeout', 'idle')])).toBe(false)
  })
  it('prior-dead + new-open -> continue', async () => {
    expect(await decide([terminated('dead'), started, consumed])).toBe(true)
  })
  it('shut-prior + new-open -> continue', async () => {
    expect(await decide([terminated('closed', 'daemon_shutdown', 'idle'), started, consumed])).toBe(
      true,
    )
  })
  it('prior-completed + new completed -> no', async () => {
    expect(
      await decide([terminated('closed', 'manual', 'idle'), started, consumed, completed]),
    ).toBe(false)
  })
  it('prior-shutdown + new generation completed -> no (v9 misjudged this as continue)', async () => {
    expect(
      await decide([
        started,
        consumed,
        interrupted,
        terminated('closed', 'daemon_shutdown', 'turn-running'),
        started,
        consumed,
        completed,
      ]),
    ).toBe(false)
  })
  it('listControlFacts returns only raw control facts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'restart-continuation-'))
    dirs.push(dir)
    const path = join(dir, 'store.sqlite')
    const writer = new SessionMessageWriter(1, path)
    writer.append(
      {
        runtimeType: 'test',
        kind: 'raw',
        contentType: 'sdk_message',
        refSeq: null,
        content: JSON.stringify({ role: 'assistant', content: 'large' }),
      },
      [],
    )
    writer.append(
      {
        runtimeType: 'test',
        kind: 'raw',
        contentType: 'control_fact',
        refSeq: null,
        content: JSON.stringify({ type: 'TurnStarted', turnId: 1 }),
      },
      [],
    )
    writer.close()
    const reader = new SessionMessageReader(1, path)
    try {
      expect(reader.listAfterUnbounded(0)).toHaveLength(2)
      const facts = reader.listControlFacts(0)
      expect(facts).toHaveLength(1)
      expect(facts[0]?.contentType).toBe('control_fact')
    } finally {
      reader.close()
    }
  })

  it('double graceful shutdown masks the first interrupted turn -> continue', async () => {
    expect(
      await decide([
        started,
        consumed,
        interrupted,
        terminated('closed', 'daemon_shutdown', 'turn-running'),
        terminated('closed', 'daemon_shutdown', 'idle'),
      ]),
    ).toBe(true)
  })
  it('dead terminal masks an earlier shutdown interruption -> continue', async () => {
    expect(
      await decide([
        started,
        consumed,
        interrupted,
        terminated('closed', 'daemon_shutdown', 'turn-running'),
        terminated('dead'),
      ]),
    ).toBe(true)
  })
  it('shutdown interruption followed by a raw continuation prompt then crash -> continue', async () => {
    expect(
      await decide([
        started,
        consumed,
        interrupted,
        terminated('closed', 'daemon_shutdown', 'turn-running'),
        { rawContentType: 'user_prompt', rawContent: { role: 'user', content: 'continue' } },
      ]),
    ).toBe(true)
  })
})

function resourceTerminated(
  closeCause: 'resource_killed' | 'stalled',
  options: { status?: string; notice?: string | null; dead?: boolean } = {},
): Fact {
  const notice = options.notice === undefined ? '⚠️ 资源熔断' : options.notice
  if (options.dead)
    return {
      type: 'SessionTerminated',
      reason: 'dead',
      closeCause,
      ...(notice === null ? {} : { notice }),
    }
  return {
    type: 'SessionTerminated',
    reason: 'closed',
    closeInfo: {
      closeCause,
      ...(options.status === undefined ? {} : { status: options.status }),
    },
    ...(notice === null ? {} : { notice }),
  }
}

describe('shouldRecoverResourceKillFromFacts', () => {
  it('resource kill during an open turn -> recover', async () => {
    expect(
      await decide(
        [started, resourceTerminated('resource_killed', { status: 'turn-running' })],
        shouldRecoverResourceKillFromFacts,
      ),
    ).toBe(true)
  })

  it('dead close failure with top-level closeCause and open turn -> recover', async () => {
    expect(
      await decide(
        [started, resourceTerminated('resource_killed', { dead: true })],
        shouldRecoverResourceKillFromFacts,
      ),
    ).toBe(true)
  })

  it('idle kill with a completed turn -> do not recover', async () => {
    expect(
      await decide(
        [started, completed, resourceTerminated('resource_killed', { status: 'idle' })],
        shouldRecoverResourceKillFromFacts,
      ),
    ).toBe(false)
  })

  it('missing notice -> do not recover', async () => {
    expect(
      await decide(
        [started, resourceTerminated('resource_killed', { notice: null })],
        shouldRecoverResourceKillFromFacts,
      ),
    ).toBe(false)
  })

  it('reads the notice from details of the same raw terminal fact', async () => {
    expect(
      await decide(
        [
          started,
          {
            rawContentType: 'control_fact',
            rawContent: {
              type: 'SessionTerminated',
              reason: 'closed',
              closeInfo: { closeCause: 'resource_killed', status: 'turn-running' },
              details: {
                closeCause: 'resource_killed',
                dimension: 'memory',
                notice: '⚠️ 资源熔断 notice',
              },
            },
          },
        ],
        shouldRecoverResourceKillFromFacts,
      ),
    ).toBe(true)
  })

  it('ignores normalized display rows when the raw terminal has no notice', async () => {
    expect(
      await decide(
        [
          started,
          {
            rawContentType: 'control_fact',
            rawContent: {
              type: 'SessionTerminated',
              reason: 'closed',
              closeInfo: { closeCause: 'resource_killed', status: 'turn-running' },
            },
            normalizedNotice: '⚠️ 资源熔断 notice',
          },
        ],
        shouldRecoverResourceKillFromFacts,
      ),
    ).toBe(false)
  })

  it('second resource kill before a completed turn -> do not recover', async () => {
    expect(
      await decide(
        [
          started,
          interrupted,
          resourceTerminated('resource_killed', { status: 'turn-running' }),
          interrupted,
          resourceTerminated('resource_killed', { status: 'turn-running' }),
        ],
        shouldRecoverResourceKillFromFacts,
      ),
    ).toBe(false)
  })

  it('resource kill after a completed turn resets the one-restart budget -> recover', async () => {
    expect(
      await decide(
        [
          started,
          resourceTerminated('resource_killed', { status: 'turn-running' }),
          completed,
          started,
          resourceTerminated('resource_killed', { status: 'turn-running' }),
        ],
        shouldRecoverResourceKillFromFacts,
      ),
    ).toBe(true)
  })

  it('synthetic-only recovery turn does not reset the one-restart budget -> do not recover', async () => {
    expect(
      await decide(
        [
          started,
          interrupted,
          resourceTerminated('resource_killed', { status: 'turn-running' }),
          started,
          { type: 'InputConsumed', inputId: 'syn:1' },
          interrupted,
          resourceTerminated('resource_killed', { status: 'turn-running' }),
        ],
        shouldRecoverResourceKillFromFacts,
      ),
    ).toBe(false)
  })

  it('new real event batch resets the one-restart budget -> recover', async () => {
    expect(
      await decide(
        [
          started,
          interrupted,
          resourceTerminated('resource_killed', { status: 'turn-running' }),
          started,
          { type: 'InputConsumed', inputId: 'syn:1' },
          interrupted,
          resourceTerminated('resource_killed', { status: 'turn-running' }),
          started,
          { type: 'InputConsumed', inputId: 'evt:42' },
          interrupted,
          resourceTerminated('resource_killed', { status: 'turn-running' }),
        ],
        shouldRecoverResourceKillFromFacts,
      ),
    ).toBe(true)
  })

  it('real event batch before the previous terminal does not reset -> do not recover', async () => {
    expect(
      await decide(
        [
          started,
          { type: 'InputConsumed', inputId: 'evt:1' },
          interrupted,
          resourceTerminated('resource_killed', { status: 'turn-running' }),
          started,
          { type: 'InputConsumed', inputId: 'syn:1' },
          interrupted,
          resourceTerminated('resource_killed', { status: 'turn-running' }),
        ],
        shouldRecoverResourceKillFromFacts,
      ),
    ).toBe(false)
  })
})
