import { describe, expect, it } from 'vitest'
import {
  parseBashInput,
  parseBashResult,
  parseEditInput,
  parseReadInput,
  parseReadResult,
  parseRunCodeInput,
  parseWriteInput,
  unwrapToolResultEnvelope,
} from '@/utils/tool-result-parser'

describe('parseReadInput', () => {
  it('extracts file_path from valid JSON', () => {
    const result = parseReadInput('{"file_path": "/src/app.ts"}')
    expect(result).toEqual({ filePath: '/src/app.ts' })
  })

  it('extracts pi path from valid JSON', () => {
    const result = parseReadInput('{"path": "./tmp/proposal.md"}')
    expect(result).toEqual({ filePath: './tmp/proposal.md' })
  })

  it('prefers file_path when both shapes are present', () => {
    const result = parseReadInput('{"file_path": "/claude.ts", "path": "/pi.ts"}')
    expect(result).toEqual({ filePath: '/claude.ts' })
  })

  it('returns null for invalid JSON', () => {
    expect(parseReadInput('not json')).toBeNull()
  })

  it('returns null when file_path is missing', () => {
    expect(parseReadInput('{"other": "value"}')).toBeNull()
  })

  it('returns null when file_path is not a string', () => {
    expect(parseReadInput('{"file_path": 123}')).toBeNull()
  })
})

describe('parseWriteInput', () => {
  it('extracts file_path and content', () => {
    const result = parseWriteInput('{"file_path": "/src/app.ts", "content": "const x = 1"}')
    expect(result).toEqual({ filePath: '/src/app.ts', content: 'const x = 1' })
  })

  it('extracts pi path and content', () => {
    const result = parseWriteInput('{"path": "/src/app.ts", "content": "const x = 1"}')
    expect(result).toEqual({ filePath: '/src/app.ts', content: 'const x = 1' })
  })

  it('returns null when file_path is missing', () => {
    expect(parseWriteInput('{"content": "hello"}')).toBeNull()
  })
})

describe('parseEditInput', () => {
  it('extracts a canonical single edit', () => {
    const result = parseEditInput(
      '{"file_path": "/src/app.ts", "old_string": "a", "new_string": "b"}',
    )
    expect(result).toEqual({
      filePath: '/src/app.ts',
      edits: [{ oldString: 'a', newString: 'b' }],
    })
  })

  it('extracts pi edits', () => {
    const result = parseEditInput(
      '{"path": "/src/app.ts", "edits": [{"oldText": "a", "newText": "b"}, {"oldText": "c", "newText": "d"}]}',
    )
    expect(result).toEqual({
      filePath: '/src/app.ts',
      edits: [
        { oldString: 'a', newString: 'b' },
        { oldString: 'c', newString: 'd' },
      ],
    })
  })

  it('returns null when file_path is missing', () => {
    expect(parseEditInput('{"old_string": "a", "new_string": "b"}')).toBeNull()
  })

  it('returns null for malformed pi edits', () => {
    expect(parseEditInput('{"path": "/src/app.ts", "edits": []}')).toBeNull()
    expect(parseEditInput('{"path": "/src/app.ts", "edits": [{"oldText": "a"}]}')).toBeNull()
  })
})

describe('parseBashInput', () => {
  it('extracts command', () => {
    const result = parseBashInput('{"command": "ls -la"}')
    expect(result).toEqual({ command: 'ls -la' })
  })

  it('returns null when command is missing', () => {
    expect(parseBashInput('{}')).toBeNull()
  })
})

describe('parseBashResult', () => {
  it('extracts stdout, stderr, return_code from JSON', () => {
    const result = parseBashResult('{"stdout": "hello", "stderr": "", "return_code": 0}')
    expect(result).toEqual({ stdout: 'hello', stderr: '', returnCode: 0 })
  })

  it('extracts non-zero return_code', () => {
    const result = parseBashResult('{"stdout": "", "stderr": "error", "return_code": 1}')
    expect(result).toEqual({ stdout: '', stderr: 'error', returnCode: 1 })
  })

  it('returns null for plain string result', () => {
    expect(parseBashResult('hello world')).toBeNull()
  })
})

describe('parseReadResult', () => {
  it('returns content for non-empty string', () => {
    expect(parseReadResult('file content')).toBe('file content')
  })

  it('returns null for empty string', () => {
    expect(parseReadResult('')).toBeNull()
  })

  it('returns null for whitespace-only string', () => {
    expect(parseReadResult('   \n  ')).toBeNull()
  })
})

describe('parseRunCodeInput', () => {
  it('extracts code and description', () => {
    const input = JSON.stringify({ code: 'return 1', description: 'Count things' })
    expect(parseRunCodeInput(input)).toEqual({ code: 'return 1', description: 'Count things' })
  })

  it('allows a missing description', () => {
    expect(parseRunCodeInput('{"code":"return 1"}')).toEqual({
      code: 'return 1',
      description: undefined,
    })
  })

  it('returns null when code is missing or invalid JSON', () => {
    expect(parseRunCodeInput('{"description":"x"}')).toBeNull()
    expect(parseRunCodeInput('not json')).toBeNull()
  })
})

describe('unwrapToolResultEnvelope', () => {
  it('unwraps the DSH content envelope', () => {
    const envelope = JSON.stringify({
      content: { text: 'HELLO\nworld', type: 'text' },
      type: 'content',
    })
    expect(unwrapToolResultEnvelope(envelope)).toBe('HELLO\nworld')
  })

  it('returns plain text unchanged', () => {
    expect(unwrapToolResultEnvelope('just text')).toBe('just text')
  })

  it('returns malformed JSON unchanged', () => {
    expect(unwrapToolResultEnvelope('{not json')).toBe('{not json')
  })

  it('does not unwrap other content shapes', () => {
    const arrayContent = '{"type":"content","content":[{"type":"text","text":"x"}]}'
    expect(unwrapToolResultEnvelope(arrayContent)).toBe(arrayContent)
    const notContent = '{"type":"tool","content":{"type":"text","text":"x"}}'
    expect(unwrapToolResultEnvelope(notContent)).toBe(notContent)
    expect(unwrapToolResultEnvelope('{"a":1}')).toBe('{"a":1}')
  })

  it('does not unwrap a Claude structured bash result', () => {
    const structured = JSON.stringify({ stdout: 'ok', stderr: '', return_code: 0 })
    expect(unwrapToolResultEnvelope(structured)).toBe(structured)
  })
})
