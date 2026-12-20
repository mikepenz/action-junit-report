import * as core from '@actions/core'
import {Annotation, TestResult} from './testParser.js'
import * as github from '@actions/github'
import {buildLink, buildList, buildTable, escapeHtml, truncate, truncateBytes} from './utils.js'
import {SummaryTableRow} from './types.js'

type GitHub = ReturnType<typeof github.getOctokit>
const context = github.context

// the Checks API accepts at most 50 annotations per request
const MAX_ANNOTATIONS_PER_REQUEST = 50

// maximum annotation sizes of the checks API: https://docs.github.com/en/rest/checks/runs#create-a-check-run
const ANNOTATION_TITLE_MAX_LENGTH = 255
const ANNOTATION_TEXT_MAX_BYTES = 65535

// maximum length of a comment body accepted by GitHub
const MAX_COMMENT_LENGTH = 65536
const SECTION_SEPARATOR = '\n\n'

/**
 * Shortens the annotation fields to the sizes accepted by the checks API, one oversized annotation fails the whole request.
 */
function limitAnnotation(annotation: Annotation): Annotation {
  return {
    ...annotation,
    title: truncate(annotation.title, ANNOTATION_TITLE_MAX_LENGTH),
    message: truncateBytes(annotation.message, ANNOTATION_TEXT_MAX_BYTES),
    raw_details: truncateBytes(annotation.raw_details, ANNOTATION_TEXT_MAX_BYTES)
  }
}

/**
 * Finds the check run of the job this step is running in: in GitHub Actions the id of a job is the id of its check run.
 * The in progress job of the current run attempt on this runner is the current job, which does not depend on the job's
 * display name (custom `name`, matrix values, reusable workflows). Returns undefined when it can't be determined, e.g.
 * without the `actions: read` permission.
 */
export async function findRunningJobCheckRunId(octokit: GitHub): Promise<number | undefined> {
  const runId = Number(process.env['GITHUB_RUN_ID'])
  const attempt = Number(process.env['GITHUB_RUN_ATTEMPT'] || 1)
  const runnerName = process.env['RUNNER_NAME']
  if (!runId || !runnerName) {
    return undefined
  }

  try {
    const jobs = await octokit.paginate(octokit.rest.actions.listJobsForWorkflowRunAttempt, {
      ...github.context.repo,
      run_id: runId,
      attempt_number: attempt,
      per_page: 100
    })
    // a runner executes a single job at a time
    const matches = jobs.filter(job => job.status === 'in_progress' && job.runner_name === runnerName)
    if (matches.length === 1) {
      return matches[0].id
    }
    core.debug(
      `Found ${matches.length} in progress jobs on runner '${runnerName}' in run ${runId}, expected exactly one`
    )
  } catch (error) {
    core.info(
      `ℹ️ Could not look up the running job (${error}), using 'job_name' instead. Grant 'actions: read' to find the job without 'job_name'.`
    )
  }
  return undefined
}

export interface CheckInfo {
  name: string
  url: string
}

/**
 * The one-line summary of a check, e.g. "10 tests run, 8 passed, 1 skipped, 1 failed, 1 flaky, 2 retried."
 * Flaky tests and retries are only mentioned when asked for (flaky_summary) and there are some (they need check_retries).
 * Without any test it is 'No test results found!' (the skipped tests are part of the total).
 */
export function buildTitle(testResult: TestResult, flakySummary = false): string {
  if (testResult.totalCount <= 0) {
    return 'No test results found!'
  }
  let title = `${testResult.totalCount} tests run, ${testResult.passed} passed, ${testResult.skipped} skipped, ${testResult.failed} failed`
  if (flakySummary && testResult.flaky > 0) {
    title += `, ${testResult.flaky} flaky`
  }
  if (flakySummary && testResult.retried > 0) {
    title += `, ${testResult.retried} retried`
  }
  return `${title}.`
}

export async function annotateTestResult(
  testResult: TestResult,
  token: string,
  headSha: string,
  checkAnnotations: boolean,
  annotateOnly: boolean,
  updateCheck: boolean,
  annotateNotice: boolean,
  jobName: string,
  includePassed = true,
  flakySummary = false,
  runningJobCheckRunId?: number
): Promise<CheckInfo | undefined> {
  // skipped tests are only listed in the detailed summary (include_skipped) unless passed tests are included
  const annotations = testResult.globalAnnotations.filter(
    annotation =>
      (annotateNotice || annotation.annotation_level !== 'notice') && (includePassed || annotation.status !== 'skipped')
  )
  const title = buildTitle(testResult, flakySummary)

  core.info(`ℹ️ - ${testResult.checkName} - ${title}`)

  const conclusion: 'success' | 'failure' = testResult.failed <= 0 ? 'success' : 'failure'

  for (const annotation of annotations) {
    core.info(`   🧪 - ${annotation.path} | ${annotation.message.split('\n', 1)[0]}`)
  }

  const octokit = github.getOctokit(token)
  if (annotateOnly) {
    // only create annotaitons, no check
    for (const annotation of annotations) {
      const properties: core.AnnotationProperties = {
        title: annotation.title,
        file: annotation.path,
        startLine: annotation.start_line,
        endLine: annotation.end_line,
        startColumn: annotation.start_column,
        endColumn: annotation.end_column
      }
      if (annotation.annotation_level === 'failure') {
        core.error(annotation.message, properties)
      } else if (annotation.annotation_level === 'warning') {
        core.warning(annotation.message, properties)
      } else if (annotateNotice) {
        core.notice(annotation.message, properties)
      }
    }
    return undefined // No check created, so no URL to return
  } else {
    // check status is being created, annotations are included in this (if not diasbled by "checkAnnotations")
    if (updateCheck) {
      // the running job's check (see findRunningJobCheckRunId) is independent of the job's name, which is only the fallback
      let check_run_id = runningJobCheckRunId
      if (check_run_id === undefined) {
        const checks = await octokit.rest.checks.listForRef({
          ...github.context.repo,
          ref: headSha,
          check_name: jobName,
          status: 'in_progress',
          filter: 'latest'
        })

        core.debug(JSON.stringify(checks, null, 2))

        const checkRun = checks.data.check_runs[0]
        if (!checkRun) {
          core.warning(
            `⚠️ No in progress check named '${jobName}' found for ${headSha}, skipped updating it with ${testResult.checkName}. Make sure 'job_name' matches the check name of the running job, including a custom job 'name' or matrix values, or grant 'actions: read' to find the running job without it.`
          )
          return undefined
        }
        check_run_id = checkRun.id
      }
      const checkUrl = `${github.context.serverUrl}/${github.context.repo.owner}/${github.context.repo.repo}/runs/${check_run_id}`

      if (checkAnnotations) {
        core.info(`ℹ️ - ${testResult.checkName} - Updating checks (Annotations: ${annotations.length})`)
        // the first update also sets the title and summary, so it has to be sent even without annotations
        for (let i = 0; i === 0 || i < annotations.length; i = i + MAX_ANNOTATIONS_PER_REQUEST) {
          const sliced = annotations.slice(i, i + MAX_ANNOTATIONS_PER_REQUEST)
          await updateChecks(octokit, check_run_id, title, testResult.summary, sliced)
        }
      } else {
        core.info(`ℹ️ - ${testResult.checkName} - Updating checks (disabled annotations)`)
        await updateChecks(octokit, check_run_id, title, testResult.summary, [])
      }

      return {
        name: testResult.checkName,
        url: checkUrl
      }
    } else {
      const status: 'completed' | 'in_progress' | 'queued' | undefined = 'completed'
      // don't send annotations if disabled
      const adjustedAnnotations = checkAnnotations ? annotations : []
      const createCheckRequest = {
        ...github.context.repo,
        name: testResult.checkName,
        head_sha: headSha,
        status,
        conclusion,
        output: {
          title,
          summary: testResult.summary,
          annotations: adjustedAnnotations.slice(0, MAX_ANNOTATIONS_PER_REQUEST).map(limitAnnotation)
        }
      }

      core.debug(JSON.stringify(createCheckRequest, null, 2))

      core.info(`ℹ️ - ${testResult.checkName} - Creating check (Annotations: ${adjustedAnnotations.length})`)
      const checkResponse = await octokit.rest.checks.create(createCheckRequest)

      // the remaining annotations are appended by updating the created check
      try {
        for (let i = MAX_ANNOTATIONS_PER_REQUEST; i < adjustedAnnotations.length; i = i + MAX_ANNOTATIONS_PER_REQUEST) {
          const sliced = adjustedAnnotations.slice(i, i + MAX_ANNOTATIONS_PER_REQUEST)
          await updateChecks(octokit, checkResponse.data.id, title, testResult.summary, sliced)
        }
      } catch (error) {
        // the check exists at this point, keep its link and continue publishing the other results
        core.warning(`⚠️ Failed to append all annotations to ${testResult.checkName}. (${error})`)
      }

      // Return the check URL for use in job summary
      return {
        name: testResult.checkName,
        url: `${github.context.serverUrl}/${github.context.repo.owner}/${github.context.repo.repo}/runs/${checkResponse.data.id}`
      }
    }
  }
}

async function updateChecks(
  octokit: GitHub,
  check_run_id: number,
  title: string,
  summary: string,
  annotations: Annotation[]
): Promise<void> {
  const updateCheckRequest = {
    ...github.context.repo,
    check_run_id,
    output: {
      title,
      summary,
      annotations: annotations.map(limitAnnotation)
    }
  }

  core.debug(JSON.stringify(updateCheckRequest, null, 2))
  await octokit.rest.checks.update(updateCheckRequest)
}

export async function attachSummary(
  table: SummaryTableRow[],
  detailsTable: SummaryTableRow[],
  flakySummary: SummaryTableRow[],
  checkInfos: CheckInfo[] = [],
  summaryText?: string,
  failedSection = ''
): Promise<void> {
  // Add summary text if provided
  if (summaryText) {
    core.summary.addRaw(summaryText)
  }

  if (table.length > 0) {
    core.summary.addTable(table)
  }
  if (detailsTable.length > 1) {
    core.summary.addTable(detailsTable)
  }
  if (failedSection) {
    core.summary.addRaw(failedSection, true)
  }
  if (flakySummary.length > 1) {
    core.summary.addTable(flakySummary)
  }

  // Add check links to the job summary if any checks were created
  if (checkInfos.length > 0) {
    const links = checkInfos.map(checkInfo => {
      return buildLink(`View ${escapeHtml(checkInfo.name)}`, checkInfo.url)
    })
    core.summary.addList(links)
  }
  core.summary.addSeparator()
  await core.summary.write()
}

export function buildCommentIdentifier(checkName: string[]): string {
  return `<!-- Summary comment for ${JSON.stringify(checkName)} by mikepenz/action-junit-report -->`
}

export async function attachComment(
  octokit: GitHub,
  checkName: string[],
  updateComment: boolean,
  table: SummaryTableRow[],
  detailsTable: SummaryTableRow[],
  flakySummary: SummaryTableRow[],
  checkInfos: CheckInfo[] = [],
  prId?: string,
  renderFailures: (maxLength?: number) => string = () => '',
  summaryText = ''
): Promise<void> {
  // Use provided prId or fall back to context issue number
  const issueNumber = prId ? parseInt(prId, 10) : context.issue.number

  if (!issueNumber) {
    core.warning(
      `⚠️ Action requires a valid issue number (PR reference) or pr_id input to be able to attach a comment..`
    )
    return
  }

  if (table.length === 0 && detailsTable.length === 0 && flakySummary.length === 0) {
    core.debug(`Tables for comment were empty. 'skip_success_summary' enabled?`)
    return
  }

  const identifier = buildCommentIdentifier(checkName)

  // Add check links to the job summary if any checks were created
  let footer = ''
  if (checkInfos.length > 0) {
    const links = checkInfos.map(checkInfo => {
      return buildLink(`View ${escapeHtml(checkInfo.name)}`, checkInfo.url)
    })
    footer += buildList(links) + SECTION_SEPARATOR
  }

  footer += identifier

  // Single place for the size budget: fixed parts first, then the sections by priority until the limit is used up.
  // The failures are rendered before the details table, so they are the last to be cut.
  let budget = MAX_COMMENT_LENGTH - footer.length
  const fit = (render: (maxLength: number) => string): string => {
    const section = render(Math.max(0, budget - SECTION_SEPARATOR.length))
    if (section) budget -= section.length + SECTION_SEPARATOR.length
    return section
  }

  // start with the custom text like the job summary does, limited to a quarter of the comment
  const summaryPart = fit(max => summaryText.slice(0, Math.min(max, MAX_COMMENT_LENGTH / 4)))
  const summaryTable = fit(max => buildTable(table, max))
  const failedPart = fit(max => renderFailures(max))
  const flakyPart = flakySummary.length > 1 ? fit(max => buildTable(flakySummary, max)) : ''
  const detailsPart = detailsTable.length > 1 ? fit(max => buildTable(detailsTable, max)) : ''

  // the comment has to end with the identifier to be found again
  const comment = [summaryPart, summaryTable, detailsPart, failedPart, flakyPart, footer]
    .filter(Boolean)
    .join(SECTION_SEPARATOR)

  const priorComment = updateComment ? await findPriorComment(octokit, identifier, issueNumber) : undefined
  if (priorComment) {
    await octokit.rest.issues.updateComment({
      owner: context.repo.owner,
      repo: context.repo.repo,
      comment_id: priorComment,
      body: comment
    })
  } else {
    await octokit.rest.issues.createComment({
      owner: context.repo.owner,
      repo: context.repo.repo,
      issue_number: issueNumber,
      body: comment
    })
  }
}

async function findPriorComment(octokit: GitHub, identifier: string, issueNumber: number): Promise<number | undefined> {
  const comments = await octokit.paginate(octokit.rest.issues.listComments, {
    owner: context.repo.owner,
    repo: context.repo.repo,
    issue_number: issueNumber
  })

  const foundComment = comments.find(comment => comment.body?.endsWith(identifier))
  return foundComment?.id
}
