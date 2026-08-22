import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  truncateSync,
} from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildAttachmentRows } from '../../scripts/v5/import-attachments.js'
import { emptyRows, type ImportContext } from '../../scripts/v5/import-types.js'
import { reportMarkdown } from '../../scripts/v5/report.js'
import { ATTACHMENT_MAX_BYTES } from '../../src/attachment-limits.js'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('V5 attachment import', () => {
  it('reports an oversized referenced file without copying bytes or creating a row', () => {
    const tempBase = join(process.cwd(), 'tmp')
    mkdirSync(tempBase, { recursive: true })
    const root = mkdtempSync(join(tempBase, 'v5-attachment-'))
    roots.push(root)
    const uploads = join(root, 'uploads')
    const attachments = join(root, 'attachments')
    const ref = '20260801/019ed118-5560-70ba-bf51-695eeca23abe.bin'
    const sourcePath = join(uploads, ref)
    mkdirSync(join(uploads, '20260801'), { recursive: true })
    closeSync(openSync(sourcePath, 'w'))
    truncateSync(sourcePath, ATTACHMENT_MAX_BYTES + 1)

    const source = {
      prepare(sql: string) {
        return {
          iterate: () =>
            sql.includes('FROM tasks')
              ? [{ id: 'repo_1', description: `[large](attachment://${ref})` }]
              : [],
        }
      },
    }
    const report = {
      attachments: {
        filesFound: 0,
        imported: 0,
        orphans: 0,
        missing: 0,
        missingRefs: [],
        oversized: 0,
        oversizedRefs: [],
        oversizedSizeBytes: {},
        sha256: {},
      },
    }
    const ctx = {
      source,
      maps: { tasks: new Map([['repo_1', 1]]) },
      report,
    } as unknown as ImportContext
    const rows = emptyRows()

    buildAttachmentRows(ctx, rows, { uploadsDirs: [uploads], attachmentDir: attachments })

    expect(rows.attachments).toEqual([])
    expect(report.attachments).toMatchObject({
      filesFound: 1,
      imported: 0,
      missing: 0,
      oversized: 1,
      oversizedRefs: [ref],
      oversizedSizeBytes: { [ref]: ATTACHMENT_MAX_BYTES + 1 },
    })
    expect(existsSync(join(attachments, ref))).toBe(false)

    const markdown = reportMarkdown({
      computerId: 1,
      computerName: 'test',
      importedAt: 0,
      tables: [],
      taskEvents: { source: 0, imported: 0, dropped: 0 },
      agents: { source: 0, imported: 0, dropped: 0 },
      sessions: { source: 0, imported: 0, dropped: 0 },
      stubRepos: [],
      deadAuthors: [],
      renamedNames: [],
      droppedCredentialRefs: [],
      droppedAgentChanges: 0,
      mentions: { rewritten: 0, keptUnmapped: 0 },
      idRanges: {},
      ...report,
    })
    expect(markdown).toContain(`- ${ref}`)
    expect(markdown).toContain(`${ATTACHMENT_MAX_BYTES + 1} bytes`)
  })
})
