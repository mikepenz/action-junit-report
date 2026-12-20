import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {parseFile, resolveFileAndLine, resolvePath} from '../src/testParser.js'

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
