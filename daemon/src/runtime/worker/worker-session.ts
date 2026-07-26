import type { SessionMessageWriter } from '../../session/message-store/sqlite-store'
import type { IRuntimeSession, PromptResult, RuntimeInput } from '../interface'

export interface WorkerSessionOptions {
  session: IRuntimeSession
  writer: Pick<SessionMessageWriter, 'append'>
  notifyCommitted(committedThrough: number): Promise<void>
}

/** Worker-owned input boundary: durable user input always precedes Pi acceptance. */
export class WorkerSession {
  private readonly session: IRuntimeSession
  private readonly writer: Pick<SessionMessageWriter, 'append'>
  private readonly notifyCommitted: (committedThrough: number) => Promise<void>

  constructor(options: WorkerSessionOptions) {
    this.session = options.session
    this.writer = options.writer
    this.notifyCommitted = options.notifyCommitted
  }

  async input(input: RuntimeInput): Promise<PromptResult> {
    const result = this.writer.append(
      {
        runtimeType: 'pi',
        kind: 'raw',
        contentType: 'user_prompt',
        refSeq: null,
        content: JSON.stringify({ role: 'user', content: input.text }),
      },
      [
        {
          runtimeType: 'pi',
          kind: 'normalized',
          contentType: 'user_prompt',
          refSeq: null,
          content: JSON.stringify({ text: input.text }),
        },
      ],
    )
    await this.notifyCommitted(result.committedThrough)
    return this.session.prompt(input)
  }
}
