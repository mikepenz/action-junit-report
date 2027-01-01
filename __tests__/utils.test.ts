import {
  buildTable,
  escapeHtml,
  codeText,
  logInfo,
  readTransformers,
  splitList,
  truncate,
  truncateBytes
} from '../src/utils.js'
import {describe, expect, it, vi} from 'vitest'

/**
 *   Copyright 2024 Mike Penz
 */

describe('splitList', () => {
  it('should split comma separated values', async () => {
    expect(splitList(['/build/,/__pycache__/'])).toStrictEqual(['/build/', '/__pycache__/'])
  })

  it('should keep newline separated values', async () => {
    expect(splitList(['/build/', '/__pycache__/'])).toStrictEqual(['/build/', '/__pycache__/'])
  })

  it('should handle mixed separators, whitespace and empty entries', async () => {
    expect(splitList([' /build/ , ', '', '/node_modules/,'])).toStrictEqual(['/build/', '/node_modules/'])
  })

  it('should return an empty array for empty input', async () => {
    expect(splitList([])).toStrictEqual([])
  })
})

describe('readTransformers', () => {
  it('should successfully parse default transformer', async () => {
    const transformer = readTransformers('[{"searchValue":"::","replaceValue":"/"}]')
    expect(transformer).toStrictEqual([
      {
        regex: /::/gu,
        searchValue: '::',
        replaceValue: '/'
      }
    ])
  })

  it('should successfully parse custom transformer', async () => {
    const transformer = readTransformers(
      '[{"searchValue":"\\\\.","replaceValue":"/"},{"searchValue":"_t\\\\z","replaceValue":".t"}]'
    )
    expect(transformer).toStrictEqual([
      {
        regex: /\./gu,
        searchValue: '\\.',
        replaceValue: '/'
      },
      {
        searchValue: '_t\\z',
        replaceValue: '.t'
      }
    ])
  })
})

describe('codeText', () => {
  it('keeps the text within the code element', () => {
    expect(codeText('a</code>@user\n\n$x$')).toBe('<code>a&lt;/code&gt;@user&#10;&#10;$x$</code>')
  })
})

describe('logInfo', () => {
  const written = (text: string | string[]): string[] => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    logInfo(text)
    const lines = write.mock.calls.map(call => String(call[0]).replace(/\n$/, ''))
    write.mockRestore()
    return lines
  }

  it('writes the lines while the runner reads no commands', () => {
    const lines = written(['::add-mask::x', 'a ##[add-mask]y'])
    const token = lines[0].replace('::stop-commands::', '')
    expect(token).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/)
    // the text is not changed, it is the block around it which keeps it from being read
    expect(lines).toStrictEqual([`::stop-commands::${token}`, '::add-mask::x', 'a ##[add-mask]y', `::${token}::`])
  })

  it('writes one line per entry, without color codes', () => {
    expect(written('a\r\nb\rc\t\u001b[8md\u009b0m').slice(1, -1)).toStrictEqual(['a b c\t[8md0m'])
  })

  it('writes nothing without a line', () => {
    expect(written([])).toStrictEqual([])
  })
})

describe('escapeHtml', () => {
  it.each(['\n', '\r\n', '\r'])('keeps Markdown payloads inside HTML text for %j line endings', newline => {
    const escapedNewline = newline === '\n' ? '&#10;' : newline === '\r' ? '&#13;' : '&#13;&#10;'
    expect(escapeHtml(`name${newline}${newline}![image](https://example.invalid)`)).toBe(
      `name${escapedNewline}${escapedNewline}![image](https://example.invalid)`
    )
  })

  it('preserves literal entities and ordinary text as HTML text', () => {
    expect(escapeHtml('A & B <value> "quoted" &lt;tag&gt;')).toBe(
      'A &amp; B &lt;value&gt; "quoted" &amp;lt;tag&amp;gt;'
    )
  })
})

describe('buildTable', () => {
  it('should close empty cells', async () => {
    expect(
      buildTable([
        [
          {data: '', header: true},
          {data: 'Tests', header: true}
        ],
        ['', 'A']
      ])
    ).toStrictEqual('<table><tr><th></th><th>Tests</th></tr><tr><td></td><td>A</td></tr></table>')
  })

  const rows = [
    [
      {data: 'Test', header: true},
      {data: 'Result', header: true}
    ],
    ['test1', 'passed'],
    ['test2', 'passed'],
    ['test3', 'passed'],
    ['test4', 'passed'],
    ['test5', 'passed']
  ]

  it('should keep tables within the length limit', async () => {
    const table = buildTable(rows)
    expect(buildTable(rows, table.length)).toBe(table)
  })

  it('should keep the leading rows that fit and note the omitted rows', async () => {
    const table = buildTable(rows, 200)
    expect(table).toBe(
      '<table><tr><th>Test</th><th>Result</th></tr><tr><td>test1</td><td>passed</td></tr>' +
        '<tr><td colspan="2"><em>… 4 more rows not shown (size limit)</em></td></tr></table>'
    )
    expect(table.length).toBeLessThanOrEqual(200)
  })

  it('should span the note over the widest row and use the singular for one row', async () => {
    const titled = [[{data: 'title', colspan: '2'}], ...rows.slice(0, 2), ['test'.repeat(50), 'passed']]
    const fits = (n: number): boolean => buildTable(titled, n).includes('1 more row not shown')
    const limit = Array.from({length: buildTable(titled).length}, (_, n) => n).find(fits)
    expect(limit).toBeDefined()
    expect(buildTable(titled, limit)).toContain('<td colspan="2"><em>… 1 more row not shown (size limit)</em></td>')
  })

  it('should return an empty string if not even the first row fits', async () => {
    expect(buildTable(rows, 50)).toBe('')
  })
})

describe('truncate', () => {
  it('should keep values within the limit', async () => {
    expect(truncate('abc', 3)).toBe('abc')
  })

  it('should cut values above the limit and mark the cut', async () => {
    expect(truncate('abcdef', 4)).toBe('abc…')
  })

  it('should count characters instead of UTF-16 code units', async () => {
    expect(truncate('𝒜𝒜', 2)).toBe('𝒜𝒜')
    expect(truncate('𝒜𝒜𝒜', 2)).toBe('𝒜…')
  })
})

describe('truncateBytes', () => {
  it('should keep values within the limit', async () => {
    expect(truncateBytes('äb', 3)).toBe('äb')
  })

  it('should cut values above the limit and mark the cut', async () => {
    const truncated = truncateBytes('a'.repeat(20), 10)
    expect(truncated).toBe(`${'a'.repeat(7)}…`)
    expect(Buffer.byteLength(truncated, 'utf8')).toBe(10)
  })

  it('should not split multi-byte characters', async () => {
    // 'ä' takes 2 bytes, '…' takes 3 bytes: only 2 complete characters fit into 8 bytes
    const truncated = truncateBytes('äääää', 8)
    expect(truncated).toBe('ää…')
    expect(Buffer.byteLength(truncated, 'utf8')).toBeLessThanOrEqual(8)
    expect(truncateBytes('𝒜𝒜𝒜', 10)).toBe('𝒜…')
  })
})
