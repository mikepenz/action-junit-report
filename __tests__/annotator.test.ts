import {vi, describe, it, expect, beforeEach, afterEach} from 'vitest'
import {
  annotateTestResult,
  attachComment,
  buildCommentIdentifier,
  buildTitle,
  findRunningJobCheckRunId
} from '../src/annotator.js'
import {buildSummaryTables} from '../src/table.js'
import {parseTestReports, TestResult} from '../src/testParser.js'

/**
 *   Copyright 2024 Mike Penz
 */

// Mock the context object with a mutable reference
const mockContextData = vi.hoisted(() => ({
  issue: {number: undefined as number | undefined},
  repo: {owner: 'test-owner', repo: 'test-repo'},
  serverUrl: 'https://github.com'
}))

// Mock the octokit returned by github.getOctokit
const mockGetOctokit = vi.hoisted(() => vi.fn())

// Mock core.warning and core.info functions
const mockWarning = vi.hoisted(() => vi.fn())
const mockInfo = vi.hoisted(() => vi.fn())

vi.mock('@actions/core', async () => {
  const actual = await vi.importActual('@actions/core')
  return {
    ...actual,
    warning: mockWarning,
    info: mockInfo
  }
})

vi.mock('@actions/github', async () => {
  const actual = await vi.importActual('@actions/github')
  return {
    ...actual,
    context: mockContextData,
    getOctokit: mockGetOctokit
  }
})

describe('attachComment', () => {
  let mockOctokit: any

  beforeEach(() => {
    // Reset mock context
    mockContextData.issue.number = undefined
    mockContextData.repo.owner = 'test-owner'
    mockContextData.repo.repo = 'test-repo'

    // Clear mock warning calls
    mockWarning.mockClear()

    // Mock octokit
    mockOctokit = {
      paginate: vi.fn(),
      rest: {
        issues: {
          listComments: vi.fn(),
          createComment: vi.fn(),
          updateComment: vi.fn()
        }
      }
    }
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('drops logs before hiding failures when tables leave little comment space', async () => {
    const result = await parseTestReports(
      'check',
      '',
      'test_results/multiple_failures/test_multiple_errors.xml',
      '*',
      true,
      true,
      false,
      [],
      undefined,
      '/'
    )
    result.globalAnnotations[0].raw_details = 'x'.repeat(20000)
    const [, , , renderFailures] = buildSummaryTables(
      [result],
      true,
      true,
      true,
      false,
      false,
      false,
      false,
      true,
      true,
      false,
      true,
      true
    )
    await attachComment(mockOctokit, ['check'], false, [['x'.repeat(55000)]], [], [], [], '123', renderFailures)
    const body = mockOctokit.rest.issues.createComment.mock.calls[0][0].body
    expect(body.length).toBeLessThanOrEqual(65536)
    expect(body).toContain('<code>testWithMultipleErrors</code>')
    expect(body).toContain('<code>testWithFailureAndError</code>')
    expect(body).toContain('Logs omitted for')
  })

  it('shortens the tables to keep the comment within the size limit', async () => {
    const rows = Array.from({length: 3000}, (_, i) => [`Test.test${i}`, '✅ passed'])
    const header = [
      {data: 'Test', header: true},
      {data: 'Result', header: true}
    ]
    const checkInfos = [{name: 'check', url: 'https://github.com/test-owner/test-repo/runs/1'}]

    await attachComment(
      mockOctokit,
      ['check'],
      false,
      [['check', '3000 ran']],
      [header, ...rows],
      [header, ...rows],
      checkInfos,
      '123'
    )

    const body: string = mockOctokit.rest.issues.createComment.mock.calls[0][0].body
    expect(body.length).toBeLessThanOrEqual(65536)
    expect(body.startsWith('<table><tr><td>check</td><td>3000 ran</td></tr></table>')).toBe(true)
    expect(body).toContain('<td>Test.test0</td>')
    expect(body).toMatch(/… \d+ more rows not shown \(size limit\)/)
    expect(body).toContain('View <code>check</code>')
    expect(body.endsWith(buildCommentIdentifier(['check']))).toBe(true)
  })

  it('keeps the failures and the identifier when the tables and the summary text are oversized', async () => {
    const rows = Array.from({length: 3000}, (_, i) => [`Test.test${i}`, '✅ passed'])
    const titleRow = [{data: '<strong>check</strong>', colspan: '2'}]
    const checkInfos = Array.from({length: 5}, (_, i) => ({name: `check${i}`, url: `https://github.com/o/r/runs/${i}`}))

    await attachComment(
      mockOctokit,
      ['check'],
      false,
      [['check', '3000 ran']],
      [titleRow, ...rows],
      [titleRow, ...rows],
      checkInfos,
      '123',
      max => `<p>FAILED SECTION ${'x'.repeat(Math.min(max ?? 0, 20000) - 20)}</p>`,
      'S'.repeat(100000)
    )

    const body: string = mockOctokit.rest.issues.createComment.mock.calls[0][0].body
    expect(body.length).toBeLessThanOrEqual(65536)
    expect(body).toContain('FAILED SECTION')
    expect(body).toContain('<td colspan="2"><em>… ')
    expect(body).toContain('View <code>check4</code>')
    expect(body.endsWith(buildCommentIdentifier(['check']))).toBe(true)
  })

  it('leaves no stray blank lines when the failures use up the budget and the other tables are dropped', async () => {
    const rows = Array.from({length: 50}, (_, i) => [`Test.test${i}`, '✅ passed'])
    const header = [
      {data: 'Test', header: true},
      {data: 'Result', header: true}
    ]

    await attachComment(
      mockOctokit,
      ['check'],
      false,
      [['check', '50 ran']],
      [header, ...rows],
      [header, ...rows],
      [],
      '123',
      max => `<p>${'x'.repeat((max ?? 0) - 7)}</p>`
    )

    const body: string = mockOctokit.rest.issues.createComment.mock.calls[0][0].body
    expect(body.length).toBeLessThanOrEqual(65536)
    expect(body).not.toContain('Test.test0')
    expect(body).not.toMatch(/\n{3,}/)
    expect(body.endsWith(buildCommentIdentifier(['check']))).toBe(true)
  })

  it('should use pr_id when provided and context.issue.number is not available', async () => {
    // Setup: no context issue number
    mockContextData.issue.number = undefined

    mockOctokit.paginate.mockResolvedValue([])

    const checkName = ['Test Check']
    const table = [
      ['Test', 'Result'],
      ['Example Test', 'Passed']
    ]
    const prId = '123'

    await attachComment(mockOctokit, checkName, false, table, [], [], [], prId)

    // Verify comment was created with correct issue number
    expect(mockOctokit.rest.issues.createComment).toHaveBeenCalledWith({
      owner: 'test-owner',
      repo: 'test-repo',
      issue_number: 123,
      body: expect.stringContaining('Example Test')
    })

    expect(mockWarning).not.toHaveBeenCalled()
  })

  it('should fall back to context.issue.number when pr_id is not provided', async () => {
    // Setup: context issue number available
    mockContextData.issue.number = 456

    mockOctokit.paginate.mockResolvedValue([])

    const checkName = ['Test Check']
    const table = [
      ['Test', 'Result'],
      ['Example Test', 'Passed']
    ]

    await attachComment(mockOctokit, checkName, false, table, [], [], [])

    // Verify comment was created with context issue number
    expect(mockOctokit.rest.issues.createComment).toHaveBeenCalledWith({
      owner: 'test-owner',
      repo: 'test-repo',
      issue_number: 456,
      body: expect.stringContaining('Example Test')
    })

    expect(mockWarning).not.toHaveBeenCalled()
  })

  it('should warn and return early when no issue number is available', async () => {
    // Setup: no context issue number and no pr_id
    mockContextData.issue.number = undefined

    const checkName = ['Test Check']
    const table = [
      ['Test', 'Result'],
      ['Example Test', 'Passed']
    ]

    await attachComment(mockOctokit, checkName, false, table, [], [], [])

    // Verify warning was called and no comment was created
    expect(mockWarning).toHaveBeenCalledWith(
      expect.stringContaining('Action requires a valid issue number (PR reference) or pr_id input')
    )
    expect(mockOctokit.rest.issues.createComment).not.toHaveBeenCalled()
  })

  it('should update existing comment when updateComment is true', async () => {
    // Setup: context issue number available
    mockContextData.issue.number = 456

    const existingComment = {
      id: 999,
      body: 'Existing comment <!-- Summary comment for ["Test Check"] by mikepenz/action-junit-report -->'
    }
    mockOctokit.paginate.mockResolvedValue([existingComment])

    const checkName = ['Test Check']
    const table = [
      ['Test', 'Result'],
      ['Example Test', 'Updated']
    ]

    await attachComment(mockOctokit, checkName, true, table, [], [], [])

    // Verify comment was updated
    expect(mockOctokit.rest.issues.updateComment).toHaveBeenCalledWith({
      owner: 'test-owner',
      repo: 'test-repo',
      comment_id: 999,
      body: expect.stringContaining('Example Test')
    })
    expect(mockOctokit.rest.issues.createComment).not.toHaveBeenCalled()
  })
  it('should warn and return early when pr_id is invalid', async () => {
    // Setup: no context issue number and invalid pr_id
    mockContextData.issue.number = undefined

    const checkName = ['Test Check']
    const table = [
      ['Test', 'Result'],
      ['Example Test', 'Passed']
    ]
    const prId = 'invalid-number'

    await attachComment(mockOctokit, checkName, false, table, [], [], [], prId)

    // Verify warning was called and no comment was created
    expect(mockWarning).toHaveBeenCalledWith(
      expect.stringContaining('Action requires a valid issue number (PR reference) or pr_id input')
    )
    expect(mockOctokit.rest.issues.createComment).not.toHaveBeenCalled()
  })

  it('should handle pr_id with leading/trailing whitespace', async () => {
    // Setup: no context issue number
    mockContextData.issue.number = undefined

    mockOctokit.paginate.mockResolvedValue([])

    const checkName = ['Test Check']
    const table = [
      ['Test', 'Result'],
      ['Example Test', 'Passed']
    ]
    const prId = '  123  '

    await attachComment(mockOctokit, checkName, false, table, [], [], [], prId)

    // Verify comment was created with correct issue number (whitespace trimmed)
    expect(mockOctokit.rest.issues.createComment).toHaveBeenCalledWith({
      owner: 'test-owner',
      repo: 'test-repo',
      issue_number: 123,
      body: expect.stringContaining('Example Test')
    })

    expect(mockWarning).not.toHaveBeenCalled()
  })

  it('should update existing comment when pr_id is provided and updateComment is true', async () => {
    // Setup: no context issue number but pr_id provided
    mockContextData.issue.number = undefined

    const existingComment = {
      id: 888,
      body: 'Existing comment <!-- Summary comment for ["Test Check"] by mikepenz/action-junit-report -->'
    }
    mockOctokit.paginate.mockResolvedValue([existingComment])

    const checkName = ['Test Check']
    const table = [
      ['Test', 'Result'],
      ['Example Test', 'Updated']
    ]
    const prId = '789'

    await attachComment(mockOctokit, checkName, true, table, [], [], [], prId)

    // Verify paginate was called with correct issue number
    expect(mockOctokit.paginate).toHaveBeenCalledWith(mockOctokit.rest.issues.listComments, {
      owner: 'test-owner',
      repo: 'test-repo',
      issue_number: 789
    })

    // Verify comment was updated
    expect(mockOctokit.rest.issues.updateComment).toHaveBeenCalledWith({
      owner: 'test-owner',
      repo: 'test-repo',
      comment_id: 888,
      body: expect.stringContaining('Example Test')
    })
    expect(mockOctokit.rest.issues.createComment).not.toHaveBeenCalled()
  })

  it('should start the comment with the job summary text', async () => {
    mockOctokit.paginate.mockResolvedValue([])

    const table = [
      ['Test', 'Result'],
      ['Example Test', 'Passed']
    ]
    const summaryText = '# Custom Header\n\nSome custom body.'

    await attachComment(mockOctokit, ['Test Check'], false, table, [], [], [], '123', undefined, summaryText)

    const body: string = mockOctokit.rest.issues.createComment.mock.calls[0][0].body
    expect(body.startsWith(`${summaryText}\n\n<table>`)).toBe(true)
    expect(body).toContain('Example Test')
  })

  it('should start the comment with the table without job summary text', async () => {
    mockOctokit.paginate.mockResolvedValue([])

    const table = [
      ['Test', 'Result'],
      ['Example Test', 'Passed']
    ]

    await attachComment(mockOctokit, ['Test Check'], false, table, [], [], [], '123')

    const body: string = mockOctokit.rest.issues.createComment.mock.calls[0][0].body
    expect(body.startsWith('<table>')).toBe(true)
  })

  it('should not comment only the job summary text when all tables are empty', async () => {
    await attachComment(mockOctokit, ['Test Check'], false, [], [], [], [], '123', undefined, 'Some custom text')

    expect(mockOctokit.rest.issues.createComment).not.toHaveBeenCalled()
    expect(mockOctokit.rest.issues.updateComment).not.toHaveBeenCalled()
  })

  it('should keep the comment within the size limit with job summary text', async () => {
    const renderFailures = vi.fn((maxLength?: number) => 'f'.repeat(maxLength ?? 0))
    const summaryText = 'x'.repeat(10000)

    await attachComment(
      mockOctokit,
      ['Test Check'],
      false,
      [['Example Test']],
      [],
      [],
      [],
      '123',
      renderFailures,
      summaryText
    )

    const body: string = mockOctokit.rest.issues.createComment.mock.calls[0][0].body
    expect(body.startsWith(summaryText)).toBe(true)
    expect(body.length).toBeLessThanOrEqual(65536)
  })
})

describe('buildCommentIdentifier', () => {
  it('should build correct identifier', () => {
    const checkName = ['Test Check']
    const identifier = buildCommentIdentifier(checkName)
    expect(identifier).toBe('<!-- Summary comment for ["Test Check"] by mikepenz/action-junit-report -->')
  })
})

const buildTestResult = (annotationCount: number, totalCount = 100): TestResult => ({
  checkName: 'JUnit Test Report',
  summary: 'summary text',
  totalCount,
  skipped: 0,
  failed: annotationCount,
  passed: totalCount - annotationCount,
  retried: 0,
  flaky: 0,
  time: 0,
  foundFiles: 1,
  globalAnnotations: Array.from({length: annotationCount}, (_, i) => ({
    path: 'src/Test.java',
    start_line: i + 1,
    end_line: i + 1,
    start_column: 0,
    end_column: 0,
    retries: 0,
    annotation_level: 'failure' as const,
    status: 'failure' as const,
    title: `Test.test${i}`,
    message: `failure ${i}`,
    raw_details: '',
    time: 0
  })),
  testResults: []
})

describe('annotateTestResult with update_check', () => {
  let mockOctokit: any

  beforeEach(() => {
    mockWarning.mockClear()
    mockOctokit = {
      rest: {
        checks: {
          listForRef: vi.fn().mockResolvedValue({data: {check_runs: [{id: 42}]}}),
          update: vi.fn().mockResolvedValue({}),
          create: vi.fn()
        }
      }
    }
    mockGetOctokit.mockReturnValue(mockOctokit)
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('updates the check title and summary when there are no annotations', async () => {
    const checkInfo = await annotateTestResult(buildTestResult(0), 'token', 'sha', true, false, true, false, 'build')

    expect(mockOctokit.rest.checks.update).toHaveBeenCalledTimes(1)
    expect(mockOctokit.rest.checks.update).toHaveBeenCalledWith({
      owner: 'test-owner',
      repo: 'test-repo',
      check_run_id: 42,
      output: {
        title: '100 tests run, 100 passed, 0 skipped, 0 failed.',
        summary: 'summary text',
        annotations: []
      }
    })
    expect(mockOctokit.rest.checks.create).not.toHaveBeenCalled()
    expect(checkInfo).toEqual({name: 'JUnit Test Report', url: 'https://github.com/test-owner/test-repo/runs/42'})
  })

  it('does not annotate skipped tests unless passed tests are included', async () => {
    const result = buildTestResult(1)
    result.globalAnnotations.push({...result.globalAnnotations[0], annotation_level: 'notice', status: 'skipped'})

    await annotateTestResult(result, 'token', 'sha', true, false, true, true, 'build', false)
    expect(mockOctokit.rest.checks.update.mock.calls[0][0].output.annotations).toHaveLength(1)

    mockOctokit.rest.checks.update.mockClear()
    await annotateTestResult(result, 'token', 'sha', true, false, true, true, 'build', true)
    expect(mockOctokit.rest.checks.update.mock.calls[0][0].output.annotations).toHaveLength(2)
  })

  it('sends annotations in batches of 50', async () => {
    await annotateTestResult(buildTestResult(51), 'token', 'sha', true, false, true, false, 'build')

    const updates = mockOctokit.rest.checks.update.mock.calls
    expect(updates).toHaveLength(2)
    expect(updates[0][0].output.annotations).toHaveLength(50)
    expect(updates[1][0].output.annotations).toHaveLength(1)
  })

  it('updates the check without annotations when check_annotations is disabled', async () => {
    await annotateTestResult(buildTestResult(3), 'token', 'sha', false, false, true, false, 'build')

    expect(mockOctokit.rest.checks.update).toHaveBeenCalledTimes(1)
    expect(mockOctokit.rest.checks.update.mock.calls[0][0].output.annotations).toEqual([])
  })

  it('updates the in progress check matching job_name', async () => {
    mockOctokit.rest.checks.listForRef.mockResolvedValue({data: {check_runs: [{id: 42}]}})

    const checkInfo = await annotateTestResult(buildTestResult(0), 'token', 'sha', false, false, true, false, 'build')

    expect(mockOctokit.rest.checks.listForRef).toHaveBeenCalledWith({
      owner: 'test-owner',
      repo: 'test-repo',
      ref: 'sha',
      check_name: 'build',
      status: 'in_progress',
      filter: 'latest'
    })
    expect(mockOctokit.rest.checks.update).toHaveBeenCalledTimes(1)
    expect(mockOctokit.rest.checks.update.mock.calls[0][0].check_run_id).toBe(42)
    expect(checkInfo).toEqual({name: 'JUnit Test Report', url: 'https://github.com/test-owner/test-repo/runs/42'})
  })

  it('warns and skips the update when no in progress check matches job_name', async () => {
    mockOctokit.rest.checks.listForRef.mockResolvedValue({data: {check_runs: []}})

    const checkInfo = await annotateTestResult(buildTestResult(0), 'token', 'sha', false, false, true, false, 'build')

    expect(checkInfo).toBeUndefined()
    expect(mockOctokit.rest.checks.update).not.toHaveBeenCalled()
    expect(mockOctokit.rest.checks.create).not.toHaveBeenCalled()
    expect(mockWarning).toHaveBeenCalledWith(
      expect.stringContaining("No in progress check named 'build' found for sha")
    )
  })
})

describe('annotateTestResult with the running job check run', () => {
  let mockOctokit: any

  beforeEach(() => {
    mockOctokit = {
      rest: {checks: {listForRef: vi.fn(), update: vi.fn().mockResolvedValue({}), create: vi.fn()}}
    }
    mockGetOctokit.mockReturnValue(mockOctokit)
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('updates the given check run without looking it up by name', async () => {
    const checkInfo = await annotateTestResult(
      buildTestResult(1),
      'token',
      'sha',
      true,
      false,
      true,
      false,
      'build',
      true,
      false,
      77
    )

    expect(mockOctokit.rest.checks.listForRef).not.toHaveBeenCalled()
    expect(mockOctokit.rest.checks.create).not.toHaveBeenCalled()
    expect(mockOctokit.rest.checks.update).toHaveBeenCalledTimes(1)
    expect(mockOctokit.rest.checks.update.mock.calls[0][0].check_run_id).toBe(77)
    expect(checkInfo).toEqual({name: 'JUnit Test Report', url: 'https://github.com/test-owner/test-repo/runs/77'})
  })
})

describe('findRunningJobCheckRunId', () => {
  const savedEnv = {...process.env}
  let mockOctokit: any
  const job = (id: number, status: string, runner_name: string) => ({id, status, runner_name})

  beforeEach(() => {
    process.env['GITHUB_RUN_ID'] = '123'
    process.env['GITHUB_RUN_ATTEMPT'] = '2'
    process.env['RUNNER_NAME'] = 'runner-a'
    mockOctokit = {
      paginate: vi.fn().mockResolvedValue([]),
      rest: {actions: {listJobsForWorkflowRunAttempt: vi.fn()}}
    }
  })

  afterEach(() => {
    process.env = {...savedEnv}
    vi.clearAllMocks()
  })

  it('returns the in progress job of the runner, independent of the job name', async () => {
    mockOctokit.paginate.mockResolvedValue([
      job(1, 'completed', 'runner-a'),
      job(2, 'in_progress', 'runner-b'),
      job(3, 'in_progress', 'runner-a')
    ])

    expect(await findRunningJobCheckRunId(mockOctokit)).toBe(3)
    expect(mockOctokit.paginate).toHaveBeenCalledWith(mockOctokit.rest.actions.listJobsForWorkflowRunAttempt, {
      owner: 'test-owner',
      repo: 'test-repo',
      run_id: 123,
      attempt_number: 2,
      per_page: 100
    })
  })

  it('uses the first attempt without GITHUB_RUN_ATTEMPT', async () => {
    delete process.env['GITHUB_RUN_ATTEMPT']
    mockOctokit.paginate.mockResolvedValue([job(3, 'in_progress', 'runner-a')])

    expect(await findRunningJobCheckRunId(mockOctokit)).toBe(3)
    expect(mockOctokit.paginate.mock.calls[0][1].attempt_number).toBe(1)
  })

  it('returns undefined without a matching job', async () => {
    mockOctokit.paginate.mockResolvedValue([job(1, 'completed', 'runner-a'), job(2, 'in_progress', 'runner-b')])

    expect(await findRunningJobCheckRunId(mockOctokit)).toBeUndefined()
  })

  it('returns undefined when several jobs match', async () => {
    mockOctokit.paginate.mockResolvedValue([job(1, 'in_progress', 'runner-a'), job(2, 'in_progress', 'runner-a')])

    expect(await findRunningJobCheckRunId(mockOctokit)).toBeUndefined()
  })

  it('returns undefined without the run or runner environment', async () => {
    delete process.env['RUNNER_NAME']
    expect(await findRunningJobCheckRunId(mockOctokit)).toBeUndefined()

    process.env['RUNNER_NAME'] = 'runner-a'
    delete process.env['GITHUB_RUN_ID']
    expect(await findRunningJobCheckRunId(mockOctokit)).toBeUndefined()
    expect(mockOctokit.paginate).not.toHaveBeenCalled()
  })

  it('returns undefined when the jobs can not be listed, e.g. without actions: read', async () => {
    mockOctokit.paginate.mockRejectedValue(new Error('Resource not accessible by integration'))

    expect(await findRunningJobCheckRunId(mockOctokit)).toBeUndefined()
    expect(mockInfo).toHaveBeenCalledWith(expect.stringContaining("Grant 'actions: read'"))
  })
})

describe('annotateTestResult creating a check', () => {
  let mockOctokit: any

  beforeEach(() => {
    mockOctokit = {
      rest: {
        checks: {
          listForRef: vi.fn(),
          update: vi.fn().mockResolvedValue({}),
          create: vi.fn().mockResolvedValue({data: {id: 7}})
        }
      }
    }
    mockGetOctokit.mockReturnValue(mockOctokit)
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('creates the check with all annotations when there are at most 50', async () => {
    const checkInfo = await annotateTestResult(buildTestResult(50), 'token', 'sha', true, false, false, false, 'build')

    expect(mockOctokit.rest.checks.create).toHaveBeenCalledTimes(1)
    expect(mockOctokit.rest.checks.create.mock.calls[0][0].output.annotations).toHaveLength(50)
    expect(mockOctokit.rest.checks.update).not.toHaveBeenCalled()
    expect(checkInfo).toEqual({name: 'JUnit Test Report', url: 'https://github.com/test-owner/test-repo/runs/7'})
  })

  it('appends the annotations beyond the first 50 to the created check', async () => {
    const testResult = buildTestResult(120, 200)
    await annotateTestResult(testResult, 'token', 'sha', true, false, false, false, 'build')

    expect(mockOctokit.rest.checks.create).toHaveBeenCalledTimes(1)
    const created = mockOctokit.rest.checks.create.mock.calls[0][0].output
    expect(created.annotations).toEqual(testResult.globalAnnotations.slice(0, 50))

    const updates = mockOctokit.rest.checks.update.mock.calls.map((call: any[]) => call[0])
    expect(updates).toHaveLength(2)
    for (const update of updates) {
      expect(update.check_run_id).toBe(7)
      expect(update.output.title).toBe(created.title)
      expect(update.output.summary).toBe('summary text')
    }
    expect(updates[0].output.annotations).toEqual(testResult.globalAnnotations.slice(50, 100))
    expect(updates[1].output.annotations).toEqual(testResult.globalAnnotations.slice(100))
  })

  it('keeps the created check when appending annotations fails', async () => {
    mockOctokit.rest.checks.update.mockRejectedValue(new Error('Validation Failed'))

    const checkInfo = await annotateTestResult(
      buildTestResult(120, 200),
      'token',
      'sha',
      true,
      false,
      false,
      false,
      'build'
    )

    expect(mockOctokit.rest.checks.update).toHaveBeenCalledTimes(1)
    expect(mockWarning).toHaveBeenCalledWith(expect.stringContaining('Validation Failed'))
    expect(checkInfo).toEqual({name: 'JUnit Test Report', url: 'https://github.com/test-owner/test-repo/runs/7'})
  })

  it('does not send annotations when check_annotations is disabled', async () => {
    await annotateTestResult(buildTestResult(120, 200), 'token', 'sha', false, false, false, false, 'build')

    expect(mockOctokit.rest.checks.create.mock.calls[0][0].output.annotations).toEqual([])
    expect(mockOctokit.rest.checks.update).not.toHaveBeenCalled()
  })
})

describe('annotateTestResult annotation limits', () => {
  let mockOctokit: any

  const buildOversizedTestResult = (): TestResult => ({
    checkName: 'JUnit Test Report',
    summary: '',
    totalCount: 1,
    skipped: 0,
    failed: 1,
    passed: 0,
    retried: 0,
    flaky: 0,
    time: 0,
    foundFiles: 1,
    globalAnnotations: [
      {
        path: 'src/Test.java',
        start_line: 1,
        end_line: 1,
        start_column: 0,
        end_column: 0,
        retries: 0,
        annotation_level: 'failure',
        status: 'failure',
        title: `Test.${'t'.repeat(300)}`,
        message: 'ä'.repeat(40000),
        raw_details: 'x'.repeat(70000),
        time: 0
      }
    ],
    testResults: []
  })

  const expectWithinLimits = (annotations: any[]): void => {
    expect(annotations).toHaveLength(1)
    const [annotation] = annotations
    expect(annotation.title).toHaveLength(255)
    expect(annotation.title.startsWith('Test.ttt')).toBe(true)
    expect(annotation.title.endsWith('…')).toBe(true)
    expect(Buffer.byteLength(annotation.message, 'utf8')).toBeLessThanOrEqual(65535)
    expect(annotation.message.startsWith('ää')).toBe(true)
    expect(Buffer.byteLength(annotation.raw_details, 'utf8')).toBeLessThanOrEqual(65535)
    expect(annotation.raw_details.endsWith('…')).toBe(true)
  }

  beforeEach(() => {
    mockOctokit = {
      rest: {
        checks: {
          listForRef: vi.fn().mockResolvedValue({data: {check_runs: [{id: 42}]}}),
          update: vi.fn().mockResolvedValue({}),
          create: vi.fn().mockResolvedValue({data: {id: 42}})
        }
      }
    }
    mockGetOctokit.mockReturnValue(mockOctokit)
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('shortens oversized annotation fields when creating a check', async () => {
    const testResult = buildOversizedTestResult()
    await annotateTestResult(testResult, 'token', 'sha', true, false, false, false, 'build')

    expect(mockOctokit.rest.checks.create).toHaveBeenCalledTimes(1)
    expectWithinLimits(mockOctokit.rest.checks.create.mock.calls[0][0].output.annotations)
    // the summary tables keep the full details
    expect(testResult.globalAnnotations[0].raw_details).toHaveLength(70000)
  })

  it('shortens oversized annotation fields when updating a check', async () => {
    await annotateTestResult(buildOversizedTestResult(), 'token', 'sha', true, false, true, false, 'build')

    expect(mockOctokit.rest.checks.update).toHaveBeenCalledTimes(1)
    expectWithinLimits(mockOctokit.rest.checks.update.mock.calls[0][0].output.annotations)
  })
})

describe('buildTitle', () => {
  const result = (overrides: Partial<TestResult>): TestResult => ({
    checkName: 'check',
    summary: '',
    totalCount: 10,
    skipped: 1,
    failed: 1,
    passed: 8,
    retried: 0,
    flaky: 0,
    time: 0,
    foundFiles: 1,
    globalAnnotations: [],
    testResults: [],
    ...overrides
  })

  it('says so when there are no test results', () => {
    expect(buildTitle(result({totalCount: 0, skipped: 0, failed: 0, passed: 0}), true)).toBe('No test results found!')
  })

  it('is unchanged when nothing was retried', () => {
    expect(buildTitle(result({}), true)).toBe('10 tests run, 8 passed, 1 skipped, 1 failed.')
  })

  it('is unchanged without flaky_summary, even if tests were retried', () => {
    expect(buildTitle(result({flaky: 1, retried: 3}))).toBe('10 tests run, 8 passed, 1 skipped, 1 failed.')
  })

  it('mentions flaky tests', () => {
    expect(buildTitle(result({flaky: 1, retried: 1}), true)).toBe(
      '10 tests run, 8 passed, 1 skipped, 1 failed, 1 flaky, 1 retried.'
    )
  })

  it('counts flaky tests and retry attempts separately', () => {
    expect(buildTitle(result({flaky: 1, retried: 3}), true)).toBe(
      '10 tests run, 8 passed, 1 skipped, 1 failed, 1 flaky, 3 retried.'
    )
  })

  it('mentions retries of a test that kept failing, which is not flaky', () => {
    expect(buildTitle(result({retried: 2}), true)).toBe('10 tests run, 8 passed, 1 skipped, 1 failed, 2 retried.')
  })
})
