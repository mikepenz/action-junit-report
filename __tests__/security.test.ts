import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as parser from 'xml-js'
import {parseFile, resolveFileAndLine, resolvePath} from '../src/testParser.js'

vi.mock('xml-js', {spy: true})

describe('workflow command injection', () => {
  let dir: string
  let output: string[]

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ajr-sec-'))
    output = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      output.push(String(chunk))
      return true
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(dir, {recursive: true, force: true})
  })

  it('never starts a log line with report controlled text', async () => {
    const report = path.join(dir, 'report.xml')
    fs.writeFileSync(
      report,
      `<testsuite name="s" tests="1" failures="1"><testcase name="t" classname="c.T"><failure message="::stop-commands::abc">trace</failure></testcase></testsuite>`
    )
    const result = await parseFile(report)
    expect(result?.failedCount).toBe(1)
    const lines = output.join('').split('\n')
    expect(lines.some(l => l.includes('stop-commands'))).toBe(true)
    expect(lines.filter(l => l.startsWith('::') && !l.startsWith('::debug::'))).toStrictEqual([])
    expect(lines.filter(l => l.includes('stop-commands')).every(l => l.startsWith('   '))).toBe(true)
  })

  it('does not echo parser output beyond a short single line on parse errors', async () => {
    const report = path.join(dir, 'broken.xml')
    fs.writeFileSync(report, `<testsuite><a></b>\nSECRET-CONTENT ${'x'.repeat(500)}`)
    await expect(
      parseFile(report, '', false, false, false, [], undefined, '/', '', [], false, -1, true, true)
    ).rejects.toThrow()
    const text = output.join('')
    expect(text).not.toContain('SECRET-CONTENT')
    expect(text).not.toContain('x'.repeat(200))
  })
})

describe('symlinked report files', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ajr-sec-'))
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(dir, {recursive: true, force: true})
  })

  const xml = `<testsuite name="s" tests="1"><testcase name="t" classname="c.T"></testcase></testsuite>`

  it('skips symlinks unless follow_symlink is enabled', async () => {
    const target = path.join(dir, 'target.xml')
    const link = path.join(dir, 'link.xml')
    fs.writeFileSync(target, xml)
    fs.symlinkSync(target, link)
    expect(await parseFile(link)).toBeUndefined()
    expect(await parseFile(link, '', false, false, false, [], undefined, '/', '', [], true)).toBeDefined()
    expect(await parseFile(target)).toBeDefined()
  })
})

describe('report structure', () => {
  const write = (xml: string): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'report-structure-'))
    const file = path.join(dir, 'report.xml')
    fs.writeFileSync(file, xml)
    return file
  }

  it('does not let a __proto__ element add children to its parent', async () => {
    const file = write(
      '<testsuites><testsuite name="s"><testcase name="t" classname="c"><__proto__><failure message="injected"/></__proto__></testcase></testsuite></testsuites>'
    )
    const result = await parseFile(file)
    expect(result?.totalCount).toBe(1)
    expect(result?.failedCount).toBe(0)
    expect(result?.passedCount).toBe(1)
  })

  it('rejects a report that is not closed as a parse error', async () => {
    const file = write('<testsuites><testsuite name="s"><testcase name="t"/>')
    expect(await parseFile(file)).toBeUndefined()
    await expect(
      parseFile(file, '', false, false, false, [], undefined, '/', '', [], false, -1, true, true)
    ).rejects.toThrow(/Failed to parse file .* with error Converting circular structure to JSON/)
  })
})

describe('captured output and properties', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ajr-output-'))
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    fs.rmSync(dir, {recursive: true, force: true})
  })

  const parse = async (content: string) => {
    const file = path.join(dir, 'report.xml')
    fs.writeFileSync(file, `<testsuite name="s">${content}</testsuite>`)
    return parseFile(file)
  }
  const failing = '<testcase name="t" classname="c.T"><failure message="m">trace</failure></testcase>'

  it('does not take content of the output or the properties as tests', async () => {
    const result = await parse(
      `<properties>\n<property name="a" value="&lt;/properties>&#10;"/>\n<property name="b"></property></properties>
      <testcase name="t1" classname="c.T"><failure message="m">trace</failure><system-out><![CDATA[${failing}]]> &amp; ]]&gt;</system-out></testcase>
      <testcase name="t2" classname="c.T"/><system-out/><system-err><![CDATA[</system-err>]]></system-err>${failing}`
    )
    expect(result?.totalCount).toBe(3)
    expect(result?.failedCount).toBe(2)
    expect(result?.annotations.map(a => a.raw_details)).toStrictEqual(['trace', 'trace'])
  })

  it('does not pass them to the parser', async () => {
    vi.mocked(parser.xml2js).mockClear()
    const test = (output: string) =>
      `<testcase name="t" classname='c.T'><failure><![CDATA[<system-out>]]></failure>${output}</testcase>`
    const result = await parse(
      `<!-- c --><?pi ?><properties><property name="a" value="b"/></properties>${test('<system-out><![CDATA[x]]></system-out><system-err>x</system-err>')}`
    )
    expect(result?.failedCount).toBe(1)
    expect(vi.mocked(parser.xml2js).mock.calls.map(call => call[0])).toStrictEqual([
      `<testsuite name="s"><!-- c --><?pi ?><!---->${test('<!----><!---->')}</testsuite>`
    ])
  })

  it('keeps the tests between tags in comments and processing instructions', async () => {
    const result = await parse(
      `<!-- > <system-out><![CDATA[ -->${failing}<!-- ]]></system-out> --><?pi > <system-out><![CDATA[ ?>${failing}<?pi ]]></system-out> ?>`
    )
    expect(result?.failedCount).toBe(2)
  })

  it('keeps the tags in the text and the message of a failure', async () => {
    const quoted = '<system-out>a</system-out><properties></properties>'
    const result = await parse(
      `<testcase name="t" classname="c.T"><failure message="1 > 0 ${quoted}"><![CDATA[${quoted}]]></failure></testcase>`
    )
    expect(result?.annotations).toHaveLength(1)
    expect(result?.annotations[0].message).toBe(`1 > 0 ${quoted}`)
    expect(result?.annotations[0].raw_details).toBe(quoted)
  })

  it('keeps the text around an output within a failure', async () => {
    const result = await parse(
      '<testcase name="t" classname="c.T"><failure>one\n<system-out>x</system-out> two</failure></testcase>'
    )
    expect(result?.annotations[0].raw_details).toBe('one\n two')
  })

  it.each([
    '<system-out>a & b</system-out>',
    '<system-out>&unknown;</system-out>',
    '<system-out>&#0;</system-out>',
    '<system-out>a <b> c</system-out>',
    '<system-out><![CDATA[a]]>',
    '<system-err>a</system-out>',
    '<properties><property name="a & b"/></properties>',
    '<properties><property name="a"value="b"/></properties>',
    '<properties><property name="a"></properties>',
    '<properties><property hasOwnProperty="a"/></properties>',
    '<testcase name="u">&l<system-out>a</system-out>t;</testcase>',
    '<testcase name="u"/></testsuite><testsuite><system-out>a</system-out>'
  ])('still rejects a report with the malformed %s', async content => {
    expect(await parse(`${failing}${content}`)).toBeUndefined()
  })

  it.each([
    ['<testsuite>&<system-err></system-err></testsuite>', 'Unmatched closing tag: system-err'],
    [`<system-out>a</system-out><testsuite>${failing}</testsuite>`, 'Text data outside of root node.']
  ])('reports the error of the whole report for %s', async (xml, error) => {
    const file = path.join(dir, 'report.xml')
    fs.writeFileSync(file, xml)
    await expect(
      parseFile(file, '', false, false, false, [], undefined, '/', '', [], false, -1, true, true)
    ).rejects.toThrow(new RegExp(`with error ${error}$`))
  })

  it.each([
    ['a long text before another element', `<system-out>${'a'.repeat(100_000)}<b/></system-out>`],
    ['an output with many brackets', `<system-out><![CDATA[${'] '.repeat(5_000_000)}]]></system-out>`],
    ['an output with many references', `<system-out>${'&lt;'.repeat(1_000_000)}</system-out>`],
    ['many tags in a comment', `<!--${'<properties><system-out><![CDATA['.repeat(50_000)}-->`],
    ['many nested outputs', `${'<system-out>'.repeat(50_000)}${'</system-out>'.repeat(50_000)}`]
  ])(
    'stays fast for %s',
    async (_, content) => {
      // A quadratic scan of these inputs takes minutes, the test timeout fails it (also if the scan blocks)
      const result = await parse(`${content}${failing}`)
      expect(result?.failedCount).toBe(1)
    },
    10_000
  )
})

describe('resolvePath hardening', () => {
  it('rejects parent directory and absolute source names', async () => {
    for (const name of ['../../etc/passwd', 'a/../../b', '/etc/passwd', 'a/..']) {
      expect(await resolvePath('', name, [])).toBe(name)
    }
  })

  it('does not interpret glob metacharacters in the source name', async () => {
    for (const name of [
      '{CalcUtilsTest,EmailAddressTest}',
      '*',
      'Calc*',
      '@(CalcUtilsTest)',
      '+(Calc|Email)',
      'CalcUtilsTes[t]'
    ]) {
      expect(await resolvePath('', name, [])).toBe(name)
    }
  })

  it('keeps results inside the workspace', async () => {
    const workspace = path.resolve('test_results/nested') + '/'
    const result = await resolvePath(workspace, 'CalcUtilsTest', [])
    expect(result.startsWith('..')).toBe(false)
  })
})

describe('resolveFileAndLine regex', () => {
  it('stays fast for adversarial input', async () => {
    const output = ' a'.repeat(50000) + ' ' + 'a'.repeat(50000)
    const start = Date.now()
    const pos = await resolveFileAndLine(null, null, 'a', output)
    expect(pos.line).toBe(1)
    expect(Date.now() - start).toBeLessThan(2000)
  })

  it('still resolves the last file and line', async () => {
    const pos = await resolveFileAndLine(
      null,
      null,
      'pkg.MyTest',
      'at x\n at src/MyTest.java:12\n at src/MyTest.java:34 foo'
    )
    expect(pos).toStrictEqual({fileName: 'MyTest', line: 34})
  })
})
