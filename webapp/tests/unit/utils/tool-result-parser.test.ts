import { describe, expect, it } from 'vitest'
import {
  parseBashInput,
  parseBashResult,
  parseEditInput,
  parseReadInput,
  parseReadResult,
  parseWriteInput,
} from '@/utils/tool-result-parser'

describe('parseReadInput', () => {
  it('extracts file_path from valid JSON', () => {
    const result = parseReadInput('{"file_path": "/src/app.ts"}')
    expect(result).toEqual({ filePath: '/src/app.ts' })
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

  it('returns null when file_path is missing', () => {
    expect(parseWriteInput('{"content": "hello"}')).toBeNull()
  })
})

describe('parseEditInput', () => {
  it('extracts file_path, old_string, new_string', () => {
    const result = parseEditInput(
      '{"file_path": "/src/app.ts", "old_string": "a", "new_string": "b"}',
    )
    expect(result).toEqual({ filePath: '/src/app.ts', oldString: 'a', newString: 'b' })
  })

  it('returns null when file_path is missing', () => {
    expect(parseEditInput('{"old_string": "a", "new_string": "b"}')).toBeNull()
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
