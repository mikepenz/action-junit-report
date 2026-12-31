import * as core from '@actions/core'
import {Glob, glob} from 'glob/raw'
import * as fs from 'fs'
import * as parser from 'xml-js'
import * as pathHelper from 'path'
import {applyTransformer, logInfo, removePrefix} from './utils.js'

export type DecimalSeparator = '.' | ','

export interface ActualTestResult {
  name: string
  reportFile?: string
  totalCount: number
  skippedCount: number
  failedCount: number
  passedCount: number
  retriedCount: number
  flakyCount: number
  time: number
  annotations: Annotation[]
  globalAnnotations: Annotation[]
  testResults: ActualTestResult[]
}

interface TestCasesResult {
  totalCount: number
  skippedCount: number
  failedCount: number
  passedCount: number
  retriedCount: number
  flakyCount: number
  time: number
  annotations: Annotation[]
}

/** Remaining test cases to parse (-1 = unlimited), shared across all files of one parseTestReports call. */
interface ParseBudget {
  remaining: number
  truncated: boolean
}

const failureCounts = new WeakMap<Annotation[], {length: number; failures: number}>()

// Without `includePassed`, only failures use up the annotations limit: skipped tests listed due to `includeSkipped`
// and passed tests listed because they were rerun must not push failures out of the check
function limitCount(annotations: Annotation[], includePassed: boolean): number {
  if (includePassed) return annotations.length
  // annotations are only ever appended, so each call counts just the ones added since the previous call on this array
  let counted = failureCounts.get(annotations)
  if (!counted || counted.length > annotations.length) {
    counted = {length: 0, failures: 0}
    failureCounts.set(annotations, counted)
  }
  for (let i = counted.length; i < annotations.length; i++) {
    if (annotations[i].status === 'failure') counted.failures++
  }
  counted.length = annotations.length
  return counted.failures
}

/** `target.push(...items)` passes every item as an argument, which fails for a few hundred thousand of them. */
function appendAll<T>(target: T[], items: T[]): void {
  for (const item of items) target.push(item)
}

type TestCaseIssue = {
  _attributes?: {
    message?: string
    file?: string
    line?: string
  }
  _text?: string | string[] // text and CDATA sections, an array if the content is split (e.g. around `]]>` or comments)
}

export interface TestResult {
  checkName: string
  summary: string
  totalCount: number
  skipped: number
  failed: number
  passed: number
  retried: number
  flaky: number
  time: number
  foundFiles: number
  globalAnnotations: Annotation[]
  testResults: ActualTestResult[]
}

export interface Annotation {
  path: string
  start_line: number
  end_line: number
  start_column: number
  end_column: number
  retries: number
  /** Only set (to `true`) on a flaky test: one with a failed and a passed attempt, kept as passed, or with a `<flakyFailure>`/`<flakyError>`. Not set on a test that was only run several times */
  flaky?: boolean
  annotation_level: 'failure' | 'notice' | 'warning'
  status: 'success' | 'failure' | 'skipped'
  title: string
  message: string
  raw_details: string
  time: number
}

export interface Position {
  fileName: string
  line: number
}

export interface Transformer {
  searchValue: string
  replaceValue: string
  regex?: RegExp
}

/**
 * A classname ending with a file extension after a slash is already a file path (e.g. vitest/jest), not a dotted Java class.
 * Go package paths contain slashes too, but their last segment has no extension.
 */
function lastClassSegment(className: string): string {
  return /\/[^/]*\.[A-Za-z0-9]+$/.test(className) ? className : className.split('.').slice(-1)[0]
}

/**
 * Finds all (non overlapping) occurrences of ` <non-space>*<name><anything>:<digits>` per line of the given output.
 * Similar to a regular expression of the form ` [^ ]*name.*?:\d+`, but implemented with index based
 * scanning to guarantee linear runtime for report controlled input (no polynomial backtracking).
 * The output may also start with the location itself (e.g. `/path/to/File.swift:42`), without a leading space.
 * Then the `:<digits>` has to be part of that first token (`^[^ ]*name[^ ]*?:\d+`), so text such as
 * `MyTest.test failed at 10:15:30` is not taken as a location.
 */
function findFileLineMatches(output: string, name: string): string[] {
  const matches: string[] = []
  if (!name) return matches
  let lastEnd = 0
  let from = 0
  let lastSpace = -1 // closest space before the current occurrence (scanned forward, keeps the runtime linear)
  let nextSpace = output.indexOf(' ')
  while (from <= output.length) {
    const idx = output.indexOf(name, from)
    if (idx < 0) break
    // `[^ ]*` may span line breaks, the leading space is simply the closest one before the name
    while (nextSpace >= 0 && nextSpace < idx) {
      lastSpace = nextSpace
      nextSpace = output.indexOf(' ', nextSpace + 1)
    }
    // without a space before the name, the match starts at the beginning of the output
    const start = Math.max(lastSpace, 0)
    if (start < lastEnd) {
      // overlaps the previous match
      from = idx + 1
      continue
    }
    // lazily find the next `:<digits>` after the name, `.*?` does not span line breaks
    const nameEnd = idx + name.length
    let lineEnd = output.indexOf('\n', nameEnd)
    if (lineEnd < 0) lineEnd = output.length
    // at the start of the output, the location has to be the first token, so it ends at the next space
    const atStart = lastSpace < 0
    const searchEnd = atStart && nextSpace >= 0 ? Math.min(lineEnd, nextSpace) : lineEnd
    let end = -1
    let colon = output.indexOf(':', nameEnd)
    while (colon >= 0 && colon < searchEnd) {
      let digitEnd = colon + 1
      while (digitEnd < output.length && output.charCodeAt(digitEnd) >= 48 && output.charCodeAt(digitEnd) <= 57)
        digitEnd++
      if (digitEnd > colon + 1) {
        end = digitEnd
        break
      }
      colon = output.indexOf(':', colon + 1)
    }
    if (end < 0) {
      // at the start, occurrences before `searchEnd` only search a part of the same range, so continue after it
      // (an occurrence after the space can still match), otherwise nothing on the rest of this line can match
      from = atStart ? Math.max(searchEnd, idx + 1) : lineEnd + 1
      continue
    }
    matches.push(output.slice(start, end))
    lastEnd = end
    from = end
  }
  return matches
}

/**
 * Copyright 2020 ScaCap
 * https://github.com/ScaCap/action-surefire-report/blob/master/utils.js#L6
 *
 * Modification Copyright 2022 Mike Penz
 * https://github.com/mikepenz/action-junit-report/
 */
export async function resolveFileAndLine(
  file: string | null,
  line: string | null,
  className: string,
  output: string
): Promise<Position> {
  let fileName = file ? file : lastClassSegment(className)
  const lineNumber = safeParseInt(line)
  try {
    if (fileName && lineNumber) {
      return {fileName, line: lineNumber}
    }

    const searchName = fileName.replace('::', '/') // Rust test output contains colons between package names - See: https://github.com/mikepenz/action-junit-report/pull/359

    const matches = findFileLineMatches(output, searchName)
    if (!matches.length) return {fileName, line: lineNumber || 1}

    const [lastItem] = matches.slice(-1)
    const lineTokens = lastItem.split(':')
    line = lineTokens.pop() || '0'

    // check, if the error message is from a rust file -- this way we have the chance to find
    // out the involved test file
    // See: https://github.com/mikepenz/action-junit-report/pull/360
    {
      const lineNumberPrefix = lineTokens.pop() || ''
      if (lineNumberPrefix.endsWith('.rs')) {
        fileName = lineNumberPrefix.split(' ').pop() || ''
      }
    }

    core.debug(`Resolved file ${fileName} and line ${line}`)

    return {fileName, line: safeParseInt(line) || -1}
  } catch (error: unknown) {
    core.warning(`⚠️ Failed to resolve file (${file}) and/or line (${line}) for ${className} (${error})`)
    return {fileName, line: safeParseInt(line) || -1}
  }
}

/**
 * Parse the provided string line number, and return its value, or null if it is not available or NaN.
 */
function safeParseInt(line: string | null): number | null {
  if (!line) return null
  const parsed = parseInt(line)
  if (isNaN(parsed)) return null
  return parsed
}

/**
 * Copyright 2020 ScaCap
 * https://github.com/ScaCap/action-surefire-report/blob/master/utils.js#L18
 *
 * Modification Copyright 2022 Mike Penz
 * https://github.com/mikepenz/action-junit-report/
 */
export interface ResolvePathContext {
  stackTrace?: string
  className?: string
  testName?: string
}

const resolvePathCache = new Map<string, string[]>()
const candidateContentCache = new Map<string, string | null>()
const MAX_DISAMBIGUATION_CANDIDATES = 20
const MAX_DISAMBIGUATION_FILE_BYTES = 1_048_576
const MAX_DISAMBIGUATION_TRACE_CHARS = 131_072

function isPathBoundaryBefore(ch: string): boolean {
  return !/[A-Za-z0-9_.-]/.test(ch)
}

function isPathBoundaryAfter(text: string, end: number): boolean {
  if (end >= text.length) return true
  const ch = text[end]
  if (/[A-Za-z0-9_-]/.test(ch)) return false
  if (ch === '.' && end + 1 < text.length && /[A-Za-z0-9]/.test(text[end + 1])) return false
  return true
}

function containsPathSuffix(trace: string, suffix: string): boolean {
  let from = 0
  while (from <= trace.length - suffix.length) {
    const idx = trace.indexOf(suffix, from)
    if (idx < 0) return false
    const okBefore = idx === 0 || isPathBoundaryBefore(trace[idx - 1])
    const okAfter = isPathBoundaryAfter(trace, idx + suffix.length)
    if (okBefore && okAfter) return true
    from = idx + 1
  }
  return false
}

function readCandidateContent(fullPath: string): string | null {
  if (candidateContentCache.has(fullPath)) {
    return candidateContentCache.get(fullPath) ?? null
  }
  try {
    const stat = fs.statSync(fullPath)
    if (!stat.isFile() || stat.size > MAX_DISAMBIGUATION_FILE_BYTES) {
      candidateContentCache.set(fullPath, null)
      return null
    }
    const content = fs.readFileSync(fullPath, 'utf8')
    candidateContentCache.set(fullPath, content)
    return content
  } catch {
    candidateContentCache.set(fullPath, null)
    return null
  }
}

function selectBestCandidate(candidates: string[], searchRoot: string, context?: ResolvePathContext): string {
  if (candidates.length <= 1 || !context) return candidates[0]
  let pool = candidates

  // 1. Prefer the candidate whose directory+file suffix appears in the failure output / stack trace.
  if (context.stackTrace) {
    const boundedTrace =
      context.stackTrace.length > MAX_DISAMBIGUATION_TRACE_CHARS
        ? `${context.stackTrace.slice(0, MAX_DISAMBIGUATION_TRACE_CHARS / 2)}\n${context.stackTrace.slice(-MAX_DISAMBIGUATION_TRACE_CHARS / 2)}`
        : context.stackTrace
    const trace = boundedTrace.includes('\\') ? boundedTrace.replace(/\\/g, '/') : boundedTrace
    let bestScore = 0
    let bestPool: string[] = []
    for (const candidate of pool) {
      const segments = candidate.replace(/\\/g, '/').split('/').filter(Boolean)
      let matchedSegments = 0
      for (let len = segments.length; len >= 2; len--) {
        const suffix = segments.slice(segments.length - len).join('/')
        if (containsPathSuffix(trace, suffix)) {
          matchedSegments = len
          break
        }
      }
      if (matchedSegments > bestScore) {
        bestScore = matchedSegments
        bestPool = [candidate]
      } else if (matchedSegments > 0 && matchedSegments === bestScore) {
        bestPool.push(candidate)
      }
    }
    if (bestPool.length === 1) return bestPool[0]
    if (bestPool.length > 1) pool = bestPool
  }

  // 2. Match dotted or slash-delimited package/module segments from classname against candidate directories.
  if (pool.length > 1 && context.className) {
    const classSegments = context.className
      .replace(/::/g, '/')
      .replace(/\\/g, '/')
      .replace(/\./g, '/')
      .split('/')
      .filter(Boolean)
    if (classSegments.length >= 2) {
      let bestScore = 0
      let bestPool: string[] = []
      for (const candidate of pool) {
        const withoutExt = candidate.replace(/\\/g, '/').replace(/\.[^/.]+$/, '')
        const candSegments = withoutExt.split('/').filter(Boolean)
        let matched = 0
        while (
          matched < classSegments.length &&
          matched < candSegments.length &&
          candSegments[candSegments.length - 1 - matched] === classSegments[classSegments.length - 1 - matched]
        ) {
          matched++
        }
        if (matched >= 2) {
          if (matched > bestScore) {
            bestScore = matched
            bestPool = [candidate]
          } else if (matched === bestScore) {
            bestPool.push(candidate)
          }
        }
      }
      if (bestPool.length === 1) return bestPool[0]
      if (bestPool.length > 1) pool = bestPool
    }
  }

  // 3. Fall back to checking which candidate file contains the testcase / scenario name.
  if (pool.length > 1 && pool.length <= MAX_DISAMBIGUATION_CANDIDATES && context.testName) {
    const contentMatches: string[] = []
    for (const candidate of pool) {
      const fullPath = pathHelper.resolve(searchRoot, candidate)
      const content = readCandidateContent(fullPath)
      if (content && content.includes(context.testName)) {
        contentMatches.push(candidate)
      }
    }
    if (contentMatches.length === 1) return contentMatches[0]
    if (contentMatches.length > 1) pool = contentMatches
  }

  return pool[0]
}

/**
 * The source name originates from the (untrusted) report, and is embedded into a glob pattern.
 * Reject anything that could escape the workspace.
 */
function isSafeSourceName(name: string): boolean {
  if (!name || name.includes('\0')) return false
  if (name.startsWith('/') || name.startsWith('\\') || /^[a-zA-Z]:/.test(name)) return false
  return !name.split(/[/\\]/).some(segment => segment === '..')
}

/** Escapes all glob metacharacters (wildcards, braces, extglob, classes) so the name is matched literally. */
function escapeGlob(name: string): string {
  return name.replace(/[\\*?[\]{}()!+@|]/g, '\\$&')
}

/**
 * Looking up a source file walks the whole workspace (`**\/<name>.*`), once per distinct file name. A report with many
 * failing classes would walk it thousands of times. After a few of these lookups the workspace is listed once instead,
 * and the remaining names are looked up in an index of that listing.
 */
const GLOB_LOOKUPS_BEFORE_INDEX = 3

interface WorkspaceIndex {
  /** Whether the file system matching ignores the case (default of glob on macOS and Windows) */
  nocase: boolean
  /** The paths of every entry whose name starts with `<key>.`, by that key, in the order of the listing */
  entries: Map<string, string[]>
}

const workspaceLookups = new Map<string, number>()
const workspaceIndexes = new Map<string, Promise<WorkspaceIndex>>()

/**
 * Only plain names are looked up in the index. Anything glob treats specially (path separators, hidden entries,
 * Windows paths) keeps using its own glob, so the matches stay the ones glob finds.
 */
function isIndexableName(name: string): boolean {
  return process.platform !== 'win32' && !name.startsWith('.') && !/[/\\]/.test(name)
}

/** Lists the workspace like `**\/<name>.*` does (same options), and indexes it by the part of the names before a `.` */
async function buildWorkspaceIndex(workspacePath: string, followSymlink: boolean): Promise<WorkspaceIndex> {
  const listing = new Glob(`${workspacePath}**/*`, {follow: followSymlink})
  const nocase = listing.nocase
  const entries = new Map<string, string[]>()
  for await (const result of listing.iterate()) {
    const base = pathHelper.basename(result)
    // a match of `<name>.*` is any entry of which the name starts with `<name>.`, `<name>` may contain dots itself
    for (let dot = base.indexOf('.', 1); dot >= 0; dot = base.indexOf('.', dot + 1)) {
      const key = nocase ? base.slice(0, dot).toLowerCase() : base.slice(0, dot)
      const matches = entries.get(key)
      if (matches) matches.push(result)
      else entries.set(key, [result])
    }
  }
  return {nocase, entries}
}

/** The entries of the workspace named `<sourceName>.*`. */
async function findSourceCandidates(
  workspacePath: string,
  sourceName: string,
  followSymlink: boolean
): Promise<string[]> {
  if (isIndexableName(sourceName)) {
    const workspaceKey = `${followSymlink}\0${workspacePath}`
    let index = workspaceIndexes.get(workspaceKey)
    if (!index) {
      const lookups = (workspaceLookups.get(workspaceKey) ?? 0) + 1
      workspaceLookups.set(workspaceKey, lookups)
      if (lookups > GLOB_LOOKUPS_BEFORE_INDEX) {
        index = buildWorkspaceIndex(workspacePath, followSymlink)
        workspaceIndexes.set(workspaceKey, index)
      }
    }
    if (index) {
      const {nocase, entries} = await index
      return entries.get(nocase ? sourceName.toLowerCase() : sourceName) ?? []
    }
  }
  return glob(`${workspacePath}**/${escapeGlob(sourceName)}.*`, {follow: followSymlink})
}

/**
 * Resolves the path of a given file, optionally following symbolic links.
 *
 * @param {string} workspace - The optional workspace directory.
 * @param {string} transformedFileName - The transformed file name to find.
 * @param {string[]} excludeSources - List of source paths to exclude.
 * @param {boolean} [followSymlink=false] - Whether to follow symbolic links.
 * @returns {Promise<string>} - The resolved file path.
 */
export async function resolvePath(
  workspace: string,
  transformedFileName: string,
  excludeSources: string[],
  followSymlink = false,
  context?: ResolvePathContext
): Promise<string> {
  const fileName: string = removePrefix(transformedFileName, workspace)
  let workspacePath: string
  if (workspace.length === 0 || workspace.endsWith('/')) {
    workspacePath = workspace
  } else {
    workspacePath = `${workspace}/`
  }

  const searchRoot = pathHelper.resolve(workspacePath || '.')
  const cacheKey = `${workspacePath}\0${fileName}`
  const cached = resolvePathCache.get(cacheKey)
  if (cached) {
    return selectBestCandidate(cached, searchRoot, context)
  }

  core.debug(`Resolving path for ${fileName} in ${workspacePath}`)
  const normalizedFilename = fileName.replace(/^\.\//, '') // strip relative prefix (./)
  // a nested JVM class (`Outer$Inner`, e.g. a JUnit 5 `@Nested` test) is declared in the file of its outermost class
  const sourceName = normalizedFilename.replace(/^([^/.$]+)\$[^/.]*$/, '$1')
  if (!isSafeSourceName(sourceName)) {
    core.debug(`Refusing to resolve unsafe source name: ${JSON.stringify(sourceName)}`)
    resolvePathCache.set(cacheKey, [normalizedFilename])
    return normalizedFilename
  }
  const results = await findSourceCandidates(workspacePath, sourceName, followSymlink)
  const candidates: string[] = []

  for (const result of results) {
    const absolutePath = pathHelper.resolve(result)
    // never resolve to files outside of the workspace
    if (absolutePath !== searchRoot && !absolutePath.startsWith(searchRoot + pathHelper.sep)) continue
    core.debug(`Matched file: ${absolutePath}`)

    const found = excludeSources.find(v => absolutePath.includes(v))
    if (!found) {
      const path = pathHelper.relative(searchRoot, absolutePath)
      candidates.push(path)
    }
  }
  if (candidates.length === 0) {
    resolvePathCache.set(cacheKey, [normalizedFilename])
    return normalizedFilename
  }
  resolvePathCache.set(cacheKey, candidates)
  const resolved = selectBestCandidate(candidates, searchRoot, context)
  core.debug(`Resolved path: ${resolved}`)
  return resolved
}

// The references the parser resolves for sure. A report with an unknown one is malformed
const REFERENCE = '&(?:amp|lt|gt|quot|apos|#(?:9|10|13|3[2-9]|[4-9]\\d|[1-9]\\d{2,3}));'
// Repeated groups are limited, as an endless repeat overflows the regex stack. Anything longer is left to the parser
const ATTRIBUTE = `[ \\t\\r\\n]+(?:name|value)="[^"&]*(?:${REFERENCE}[^"&]*){0,1000}"`

const UNUSED_ELEMENT = /<(system-out|system-err|properties)>/y
const OUTPUT_PART = new RegExp(`<!\\[CDATA\\[[^]*?\\]\\]>|[^<&]+|${REFERENCE}`, 'y')
const PROPERTIES_PART = new RegExp(
  `[ \\t\\r\\n]+|<property(?:${ATTRIBUTE}){0,1000}[ \\t\\r\\n]*(?:/>|></property>)`,
  'y'
)
/** A comment, CDATA section, processing instruction or tag. Quoted attribute values may contain any of them */
const MARKUP =
  /<!--[^]*?-->|<!\[CDATA\[[^]*?\]\]>|<\?[^?]*\?>|<\/?[A-Za-z_:][^"'>]*(?:(?:"[^"]*"|'[^']*')[^"'>]*){0,1000}>/y

/** The end of the unused element at `start`. -1 if there is none, or if its content is not as expected */
function findUnusedElementEnd(data: string, start: number): number {
  UNUSED_ELEMENT.lastIndex = start
  const name = UNUSED_ELEMENT.exec(data)?.[1]
  if (!name) return -1
  const part = name === 'properties' ? PROPERTIES_PART : OUTPUT_PART
  let end = UNUSED_ELEMENT.lastIndex
  part.lastIndex = end
  while (part.test(data)) end = part.lastIndex
  const closingTag = `</${name}>`
  return data.startsWith(closingTag, end) ? end + closingTag.length : -1
}

/**
 * Removes the captured output and the properties, which the action never reads. They can be most of a report (like the
 * ones of Maven Surefire), and finding their end is a lot faster than parsing them.
 *
 * Only elements the parser accepts for sure are removed, everything else is left to it: a malformed report still fails.
 * The report is untrusted, so it is matched one part at a time, which keeps the runtime linear and the regex stack small.
 */
function removeUnusedElements(data: string): string {
  let result = ''
  let copied = 0
  let depth = 0
  let start = data.indexOf('<')
  while (start >= 0) {
    let end = depth > 0 ? findUnusedElementEnd(data, start) : -1
    if (end >= 0) {
      // the empty comment keeps the text around it apart: `&l` and `t;` must not become a valid reference
      result += `${data.slice(copied, start)}<!---->`
      copied = end
    } else {
      MARKUP.lastIndex = start
      if (!MARKUP.test(data)) break
      end = MARKUP.lastIndex
      if (data[start + 1] !== '!' && data[start + 1] !== '?') {
        if (data[start + 1] === '/') depth--
        else if (data[end - 2] !== '/') depth++
        if (depth <= 0) break // end of the root element
      }
    }
    start = data.indexOf('<', end)
  }
  return result + data.slice(copied)
}

/**
 * Parses the report into the compact structure of xml-js. CDATA sections share the text key, this keeps text and CDATA
 * of an element in one array in document order, including the whitespace between the sections (otherwise sections
 * separated by a newline would be glued together).
 *
 * The result is the same as `JSON.parse(parser.xml2json(...))`, without serializing the whole report to a string and
 * back (which needs a lot of memory for large reports). What that round trip implied is kept:
 * - A malformed report leaves circular `parent` links in the tree, serializing it failed. It still fails the same way.
 * - xml-js assigns a `__proto__` element to the prototype of its parent, instead of adding a key. The report is
 *   untrusted, its elements must not change the prototypes of the tree: they are reset, only own keys remain.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseXml(data: string): any {
  const root = parser.xml2js(data, {compact: true, cdataKey: '_text', captureSpacesBetweenElements: true})
  // iterative, as a report can be nested deeply. `leaving` marks the second visit of a node, after its children
  const nodes: object[] = [root]
  const leaving: boolean[] = [false]
  const path = new Set<object>()
  while (nodes.length > 0) {
    const node = nodes.pop() as object
    if (leaving.pop()) {
      path.delete(node)
      continue
    }
    if (path.has(node)) {
      JSON.stringify(root) // throws the error for the circular structure
      throw new Error('Converting circular structure to JSON')
    }
    if (!Array.isArray(node) && Object.getPrototypeOf(node) !== Object.prototype) {
      Object.setPrototypeOf(node, Object.prototype)
    }
    path.add(node)
    nodes.push(node)
    leaving.push(true)
    for (const child of Object.values(node)) {
      if (typeof child === 'object' && child !== null) {
        nodes.push(child)
        leaving.push(false)
      }
    }
  }
  return root
}

/**
 * Copyright 2020 ScaCap
 * https://github.com/ScaCap/action-surefire-report/blob/master/utils.js#L43
 *
 * Modification Copyright 2022 Mike Penz
 * https://github.com/mikepenz/action-junit-report/
 */
export async function parseFile(
  file: string,
  suiteRegex = '', // no-op
  includePassed = false,
  annotateNotice = false,
  checkRetries = false,
  excludeSources: string[] = ['/build/', '/__pycache__/', '/node_modules/'],
  checkTitleTemplate: string | undefined = undefined,
  breadCrumbDelimiter = '/',
  testFilesPrefix = '',
  transformer: Transformer[] = [],
  followSymlink = false,
  annotationsLimit = -1,
  truncateStackTraces = true,
  failOnParseError = false,
  globalAnnotations: Annotation[] = [],
  resolveIgnoreClassname = false,
  includeSkipped = false,
  budget: ParseBudget = {remaining: -1, truncated: false},
  reportFlaky = false,
  annotateFlaky = false,
  timeDecimalSeparator: DecimalSeparator = '.'
): Promise<ActualTestResult | undefined> {
  core.debug(`Parsing file ${file}`)

  if (!followSymlink && fs.lstatSync(file).isSymbolicLink()) {
    core.warning(`⚠️ Skipping symbolic link report file (${file}). Enable 'follow_symlink' to parse it.`)
    return undefined
  }

  const data: string = fs.readFileSync(file, 'utf8')

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let report: any
  try {
    const reduced = removeUnusedElements(data)
    try {
      report = parseXml(reduced)
    } catch (error) {
      if (reduced === data) throw error
      report = parseXml(data) // fails with the error of the whole report
    }
  } catch (error) {
    // do not echo (potentially report controlled) parser output beyond a short single line
    const reason = String(error instanceof Error ? error.message : error)
      .split('\n', 1)[0]
      .slice(0, 120)
    core.error(`⚠️ Failed to parse file (${file}) with error ${reason}`)
    if (failOnParseError) throw Error(`⚠️ Failed to parse file (${file}) with error ${reason}`)
    return undefined
  }

  // parse child test suites
  const testsuite = report.testsuites ? report.testsuites : report.testsuite

  if (!testsuite) {
    core.error(`⚠️ Failed to retrieve root test suite from file (${file})`)
    return undefined
  }

  const testResult = await parseSuite(
    testsuite,
    suiteRegex, // no-op
    '',
    breadCrumbDelimiter,
    includePassed,
    annotateNotice,
    checkRetries,
    excludeSources,
    checkTitleTemplate,
    testFilesPrefix,
    transformer,
    followSymlink,
    annotationsLimit,
    truncateStackTraces,
    globalAnnotations,
    resolveIgnoreClassname,
    includeSkipped,
    budget,
    reportFlaky,
    annotateFlaky,
    timeDecimalSeparator
  )

  if (testResult !== undefined) {
    if (!testResult.name) {
      testResult.name = pathHelper.basename(file)
    }
    testResult.reportFile = file
  }

  return testResult
}

/**
 * Derive the module of a report file from the first capture group of the given regex,
 * or `.` when the regex does not match.
 */
export function getModuleName(file: string, moduleRegex: RegExp): string {
  // globbing an absolute pattern yields absolute paths: match against the path relative to the workspace instead
  let relative = file
  if (pathHelper.isAbsolute(file)) {
    const rel = pathHelper.relative(process.env.GITHUB_WORKSPACE || process.cwd(), file)
    if (!rel.startsWith('..') && !pathHelper.isAbsolute(rel)) relative = rel
  }
  const normalized = relative.replace(/\\/g, '/').replace(/^\.\//, '')
  return moduleRegex.exec(normalized)?.[1] || '.'
}

function collectAnnotations(result: ActualTestResult): Annotation[] {
  return [...result.annotations, ...result.testResults.flatMap(collectAnnotations)]
}

/**
 * Merge the per-file results into one TestResult per module, keyed by module name.
 */
export function addToModuleResults(
  moduleResults: Map<string, TestResult>,
  checkName: string,
  summary: string,
  results: ActualTestResult[],
  moduleRegex: RegExp
): void {
  for (const actual of results) {
    const module = getModuleName(actual.reportFile ?? '', moduleRegex)
    let moduleResult = moduleResults.get(module)
    if (!moduleResult) {
      moduleResult = {
        checkName: `${checkName} | ${module}`,
        summary,
        totalCount: 0,
        skipped: 0,
        failed: 0,
        passed: 0,
        retried: 0,
        flaky: 0,
        time: 0,
        foundFiles: 0,
        globalAnnotations: [],
        testResults: []
      }
      moduleResults.set(module, moduleResult)
    }
    moduleResult.totalCount += actual.totalCount
    moduleResult.skipped += actual.skippedCount
    moduleResult.failed += actual.failedCount
    moduleResult.passed += actual.passedCount
    moduleResult.retried += actual.retriedCount
    moduleResult.flaky += actual.flakyCount
    moduleResult.time += actual.time
    moduleResult.foundFiles += 1
    // no spread: a large report would exceed the maximum number of arguments
    for (const annotation of collectAnnotations(actual)) moduleResult.globalAnnotations.push(annotation)
    moduleResult.testResults.push(actual)
  }
}

/**
 * Split the result of a single `report_paths` glob into one TestResult per report file,
 * used when `group_reports` is disabled.
 */
export function ungroupTestResult(testResult: TestResult): TestResult[] {
  return testResult.testResults.map(actual => ({
    checkName: `${testResult.checkName} | ${actual.name}`,
    summary: testResult.summary,
    totalCount: actual.totalCount,
    skipped: actual.skippedCount,
    failed: actual.failedCount,
    passed: actual.passedCount,
    retried: actual.retriedCount,
    flaky: actual.flakyCount,
    time: actual.time,
    foundFiles: 1,
    globalAnnotations: collectAnnotations(actual),
    testResults: [actual]
  }))
}

const TITLE_PLACEHOLDERS = ['FILE_NAME', 'BREAD_CRUMB', 'SUITE_NAME', 'TEST_NAME', 'CLASS_NAME'] as const
type TitlePlaceholder = (typeof TITLE_PLACEHOLDERS)[number]
const TITLE_PLACEHOLDER_REGEX = new RegExp(`{{(${TITLE_PLACEHOLDERS.join('|')})}}`, 'g')

async function parseSuite(
  /* eslint-disable  @typescript-eslint/no-explicit-any */
  suite: any,
  suiteRegex: string, // no-op
  breadCrumb: string,
  breadCrumbDelimiter = '/',
  includePassed = false,
  annotateNotice = false,
  checkRetries = false,
  excludeSources: string[],
  checkTitleTemplate: string | undefined = undefined,
  testFilesPrefix = '',
  transformer: Transformer[],
  followSymlink: boolean,
  annotationsLimit: number,
  truncateStackTraces: boolean,
  globalAnnotations: Annotation[],
  resolveIgnoreClassname = false,
  includeSkipped = false,
  budget: ParseBudget = {remaining: -1, truncated: false},
  reportFlaky = false,
  annotateFlaky = false,
  timeDecimalSeparator: DecimalSeparator = '.'
): Promise<ActualTestResult | undefined> {
  if (!suite) {
    // not a valid suite, return fast
    return undefined
  }

  let suiteName = ''
  if (suite._attributes && suite._attributes.name) {
    suiteName = suite._attributes.name
  }

  let totalCount = 0
  let skippedCount = 0
  let failedCount = 0
  let passedCount = 0
  let retriedCount = 0
  let flakyCount = 0
  let time = 0
  const annotations: Annotation[] = []

  // parse testCases
  if (suite.testcase) {
    let testcases = Array.isArray(suite.testcase) ? suite.testcase : suite.testcase ? [suite.testcase] : []
    if (budget.remaining >= 0) {
      if (testcases.length > budget.remaining) {
        testcases = testcases.slice(0, budget.remaining)
        budget.truncated = true
      }
      budget.remaining -= testcases.length
    }
    const suiteFile = suite._attributes !== undefined ? suite._attributes.file : null
    const suiteLine = suite._attributes !== undefined ? suite._attributes.line : null
    const limit =
      annotationsLimit >= 0 ? annotationsLimit - limitCount(globalAnnotations, includePassed) : annotationsLimit
    const parsedTestCases = await parseTestCases(
      suiteName,
      suiteFile,
      suiteLine,
      breadCrumb,
      testcases,
      includePassed,
      annotateNotice,
      checkRetries,
      excludeSources,
      checkTitleTemplate,
      testFilesPrefix,
      transformer,
      followSymlink,
      truncateStackTraces,
      limit,
      resolveIgnoreClassname,
      includeSkipped,
      reportFlaky,
      annotateFlaky,
      timeDecimalSeparator
    )

    // expand global annotations array
    totalCount += parsedTestCases.totalCount
    skippedCount += parsedTestCases.skippedCount
    failedCount += parsedTestCases.failedCount
    passedCount += parsedTestCases.passedCount
    retriedCount += parsedTestCases.retriedCount
    flakyCount += parsedTestCases.flakyCount
    time += parsedTestCases.time
    appendAll(annotations, parsedTestCases.annotations)
    appendAll(globalAnnotations, parsedTestCases.annotations)
  }

  // parse child test suites
  const childTestSuites = suite.testsuite
    ? Array.isArray(suite.testsuite)
      ? suite.testsuite
      : [suite.testsuite]
    : Array.isArray(suite.testsuites)
      ? suite.testsuites
      : [suite.testsuites]

  const childSuiteResults: ActualTestResult[] = []
  const childBreadCrumb = suiteName ? `${breadCrumb}${suiteName}${breadCrumbDelimiter}` : breadCrumb
  for (const childSuite of childTestSuites) {
    const childSuiteResult = await parseSuite(
      childSuite,
      suiteRegex,
      childBreadCrumb,
      breadCrumbDelimiter,
      includePassed,
      annotateNotice,
      checkRetries,
      excludeSources,
      checkTitleTemplate,
      testFilesPrefix,
      transformer,
      followSymlink,
      annotationsLimit,
      truncateStackTraces,
      globalAnnotations,
      resolveIgnoreClassname,
      includeSkipped,
      budget,
      reportFlaky,
      annotateFlaky,
      timeDecimalSeparator
    )

    if (childSuiteResult) {
      childSuiteResults.push(childSuiteResult)
      totalCount += childSuiteResult.totalCount
      skippedCount += childSuiteResult.skippedCount
      failedCount += childSuiteResult.failedCount
      passedCount += childSuiteResult.passedCount
      retriedCount += childSuiteResult.retriedCount
      flakyCount += childSuiteResult.flakyCount
      time += childSuiteResult.time
    }
  }

  return {
    name: suiteName,
    totalCount,
    skippedCount,
    failedCount,
    passedCount,
    retriedCount,
    flakyCount,
    time,
    annotations,
    globalAnnotations,
    testResults: childSuiteResults
  }
}

/**
 * Helper function to create an annotation for a test case
 */
async function createTestCaseAnnotation(
  testcase: any,
  issue: TestCaseIssue | null,
  failureIndex: number,
  totalFailures: number,
  suiteName: string,
  suiteFile: string | null,
  suiteLine: string | null,
  breadCrumb: string,
  testTime: number,
  skip: boolean,
  success: boolean,
  annotationLevel: 'failure' | 'notice' | 'warning',
  rerunsCount: number,
  annotateNotice: boolean,
  failed: boolean,
  excludeSources: string[],
  checkTitleTemplate: string | undefined,
  testFilesPrefix: string,
  transformer: Transformer[],
  followSymlink: boolean,
  truncateStackTraces: boolean,
  resolveIgnoreClassname: boolean
): Promise<Annotation> {
  // Extract stack trace from a failure/error node, joining its parts without separators.
  const content = issue?._text ?? ''
  const stackTrace: string = (Array.isArray(content) ? content.join('') : content).trim()

  const stackTraceMessage = truncateStackTraces ? stackTrace.split('\n').slice(0, 2).join('\n') : stackTrace

  // Extract message from a failure/error node.
  const message: string = (
    (issue && issue._attributes && issue._attributes.message) ||
    stackTraceMessage ||
    testcase._attributes.name
  ).trim()

  // Determine class name for resolution
  let resolveClassname = testcase._attributes.name
  if (!resolveIgnoreClassname && testcase._attributes.classname) {
    resolveClassname = testcase._attributes.classname
  }

  // Resolve file and line information
  const pos = await resolveFileAndLine(
    testcase._attributes.file || issue?._attributes?.file || suiteFile,
    testcase._attributes.line || issue?._attributes?.line || suiteLine,
    resolveClassname,
    stackTrace
  )

  // Apply transformations to filename
  let transformedFileName = pos.fileName
  for (const r of transformer) {
    transformedFileName = applyTransformer(r, transformedFileName)
  }

  // Resolve the full path
  const githubWorkspacePath = process.env['GITHUB_WORKSPACE']
  let resolvedPath: string = transformedFileName
  // a flaky test is reported as a warning, which needs the file of its source like a failure
  if (failed || annotationLevel === 'warning' || (annotateNotice && success)) {
    if (fs.existsSync(transformedFileName)) {
      resolvedPath = transformedFileName
    } else if (githubWorkspacePath && fs.existsSync(`${githubWorkspacePath}${transformedFileName}`)) {
      resolvedPath = `${githubWorkspacePath}${transformedFileName}`
    } else {
      resolvedPath = await resolvePath(githubWorkspacePath || '', transformedFileName, excludeSources, followSymlink, {
        stackTrace,
        className: resolveClassname,
        testName: testcase._attributes.name
      })
    }
  }

  core.debug(`Path prior to stripping: ${resolvedPath}`)
  if (githubWorkspacePath) {
    resolvedPath = resolvedPath.replace(`${githubWorkspacePath}/`, '') // strip workspace prefix, make the path relative
  }

  // Generate title
  let title = ''
  if (checkTitleTemplate) {
    // ensure to not duplicate the test_name if file_name is equal
    const fileName = pos.fileName !== testcase._attributes.name ? transformedFileName : ''
    const baseClassName = testcase._attributes.classname ? testcase._attributes.classname : testcase._attributes.name
    const className = lastClassSegment(baseClassName)
    const values: Record<TitlePlaceholder, string> = {
      FILE_NAME: fileName,
      BREAD_CRUMB: breadCrumb ?? '',
      SUITE_NAME: suiteName ?? '',
      TEST_NAME: testcase._attributes.name,
      CLASS_NAME: className
    }
    // one pass with a function, so nothing in the values (like `$&`) is read as a pattern or a placeholder
    title = checkTitleTemplate.replace(TITLE_PLACEHOLDER_REGEX, (_, name: TitlePlaceholder) => values[name])
  } else if (pos.fileName !== testcase._attributes.name) {
    // special handling to use class name only for title in case class name was ignored for `resolveClassname`
    if (resolveIgnoreClassname && testcase._attributes.classname) {
      title = `${testcase._attributes.classname}.${testcase._attributes.name}`
    } else {
      title = `${pos.fileName}.${testcase._attributes.name}`
    }
  } else {
    title = `${testcase._attributes.name}`
  }

  // Add failure index to title if multiple failures exist
  if (totalFailures > 1) {
    title = `${title} (failure ${failureIndex + 1}/${totalFailures})`
  }

  // optionally attach the prefix to the path
  resolvedPath = testFilesPrefix ? pathHelper.join(testFilesPrefix, resolvedPath) : resolvedPath

  return {
    path: resolvedPath,
    start_line: pos.line,
    end_line: pos.line,
    start_column: 0,
    end_column: 0,
    retries: (testcase.retries || 0) + rerunsCount,
    annotation_level: annotationLevel,
    status: skip ? 'skipped' : success ? 'success' : 'failure',
    title: escapeEmoji(title),
    message: escapeEmoji(message),
    raw_details: escapeEmoji(stackTrace),
    time: testTime,
    // only set on a flaky test, so the annotations of the other tests are unchanged
    ...(testcase.flaky === true ? {flaky: true} : {})
  }
}

/**
 * Maven Surefire reports the reruns of a test case (`rerunFailingTestsCount`) as child elements of it:
 * `flakyFailure` and `flakyError` for the failed runs of a test that passed on a rerun,
 * `rerunFailure` and `rerunError` for the failed reruns of a test that kept failing.
 */
const rerunElements = ['flakyFailure', 'flakyError', 'rerunFailure', 'rerunError']

/** The failed runs of a test that passed on a rerun: it is flaky */
const flakyRerunElements = ['flakyFailure', 'flakyError']

function countElements(testcase: any, elements: string[]): number {
  let count = 0
  for (const element of elements) {
    const value = testcase[element]
    if (value) count += Array.isArray(value) ? value.length : 1
  }
  return count
}

function countReruns(testcase: any): number {
  return countElements(testcase, rerunElements)
}

/** Values of the `status` attribute that mark a skipped test, GoogleTest writes `notrun` for a disabled one */
const skippedStatuses = ['disabled', 'ignored', 'notrun']

function isSkipped(testcase: any): boolean {
  return Boolean(testcase.skipped) || skippedStatuses.includes(testcase._attributes.status)
}

/** How good an attempt of a retried test is, when picking the one to report: Success > Failure > Skip. */
enum AttemptRank {
  Skipped,
  Failed,
  Passed
}

function attemptRank(testcase: any): AttemptRank {
  if (isSkipped(testcase)) return AttemptRank.Skipped
  return testcase.failure || testcase.error ? AttemptRank.Failed : AttemptRank.Passed
}

/**
 * The failure of the last failed attempt of a flaky test: the last of the duplicated testcases that failed
 * (check_retries), or the last `flakyFailure` / `flakyError` of a Maven Surefire test, which keeps its stack trace
 * in a child element.
 */
function lastFailedAttempt(testcase: any): TestCaseIssue | null {
  const attempts: any[] = testcase.failedAttempts ?? []
  const attempt = attempts[attempts.length - 1]
  if (attempt) {
    const issues = [attempt.failure, attempt.error].flatMap(issue =>
      !issue ? [] : Array.isArray(issue) ? issue : [issue]
    )
    return issues[issues.length - 1] ?? null
  }
  const reruns: any[] = flakyRerunElements.flatMap(element => {
    const value = testcase[element]
    return !value ? [] : Array.isArray(value) ? value : [value]
  })
  const rerun = reruns[reruns.length - 1]
  if (!rerun) return null
  return {_attributes: rerun._attributes, _text: rerun._text ?? rerun.stackTrace?._text}
}

/** The time of a test case in seconds, 0 if there is none or it is no number. The other sign only groups digits */
export function parseTime(time: string | undefined, decimalSeparator: DecimalSeparator): number {
  if (!time) return 0
  const group = decimalSeparator === ',' ? '.' : ','
  return parseFloat(time.replaceAll(group, '').replace(decimalSeparator, '.')) || 0
}

async function parseTestCases(
  suiteName: string,
  suiteFile: string | null,
  suiteLine: string | null,
  breadCrumb: string,
  testcases: any[],
  includePassed = false,
  annotateNotice = false,
  checkRetries = false,
  excludeSources: string[],
  checkTitleTemplate: string | undefined = undefined,
  testFilesPrefix = '',
  transformer: Transformer[],
  followSymlink: boolean,
  truncateStackTraces: boolean,
  limit = -1,
  resolveIgnoreClassname = false,
  includeSkipped = false,
  reportFlaky = false,
  annotateFlaky = false,
  timeDecimalSeparator: DecimalSeparator = '.'
): Promise<TestCasesResult> {
  const toIssueArray = (value: any): TestCaseIssue[] => {
    if (!value) return []
    return Array.isArray(value) ? value : [value]
  }

  const annotations: Annotation[] = []
  let totalCount = 0
  let skippedCount = 0
  let retriedCount = 0
  let flakyCount = 0
  let time = 0
  if (checkRetries) {
    // identify duplicates in case of flaky tests, and remove them
    // Use a compound key including name, classname (if available), and file (if available)
    // to prevent accidental duplicate matches across different test classes/files
    const testcaseMap = new Map<string, any>()
    for (const testcase of testcases) {
      const name = testcase._attributes.name
      const classname = testcase._attributes.classname || ''
      const file = testcase._attributes.file || ''
      const key = `${name}|${classname}|${file}`

      if (testcaseMap.get(key) !== undefined) {
        // testcase with matching key exists - this test was retried
        const previous = testcaseMap.get(key)
        const rank = attemptRank(testcase)
        const previousRank = attemptRank(previous)

        // Increment retry count for each additional occurrence
        const currentRetries = (previous.retries || 0) + 1
        retriedCount += 1

        if (rank >= previousRank) {
          // Success beats failure beats skip, and the latest attempt wins among equals.
          // The failed attempts a testcase carries are the ones before it, in order.
          testcase.retries = currentRetries
          testcase.failedAttempts =
            previousRank === AttemptRank.Failed ? [...previous.failedAttempts, previous] : previous.failedAttempts
          testcaseMap.set(key, testcase)
          core.debug(`Retried test, keeping the latest attempt for: ${key}`)
        } else {
          // A worse attempt than the kept one: keep the previous result, remembering a failure in case it is a success
          previous.retries = currentRetries
          if (rank === AttemptRank.Failed) {
            previous.failedAttempts.push(testcase)
          }
          core.debug(`Retried test, keeping the better attempt for: ${key}`)
        }
      } else {
        // Every kept testcase carries the failed attempts that are not itself: a passing one reports them as flaky.
        testcase.failedAttempts = []
        testcaseMap.set(key, testcase)
      }
    }

    // A test with a failed attempt that passed in the end is flaky. retriedCount counts every extra attempt,
    // so a test retried twice adds 2 there but only 1 here.
    for (const testcase of testcaseMap.values()) {
      if (attemptRank(testcase) === AttemptRank.Passed && testcase.failedAttempts.length > 0) {
        testcase.flaky = true
        flakyCount++
      }
    }
    testcases = Array.from(testcaseMap.values())
  }

  let testCaseFailedCount = 0 // Track number of test cases that failed

  for (const testcase of testcases) {
    totalCount++

    // fish the time-taken out of the test case attributes, if present
    const testTime = parseTime(testcase._attributes.time, timeDecimalSeparator)
    time += testTime

    const failureIssues = toIssueArray(testcase.failure)
    const errorIssues = toIssueArray(testcase.error)
    const issues = [...failureIssues, ...errorIssues]
    const testFailure = issues.length > 0 // test failed
    const skip = isSkipped(testcase)
    const failed = testFailure && !skip // test failure, but was skipped -> don't fail if a ignored test failed
    const success = !testFailure // not a failure -> thus a success
    const annotationLevel = success || skip ? 'notice' : 'failure' // a skipped test shall not fail the run

    if (skip) {
      skippedCount++
    }

    // Count this test case as failed if it has any failures (regardless of how many)
    if (failed) {
      testCaseFailedCount++
    }

    // identify the number of reruns (check this early to allow flaky tests through)
    const rerunsCount = countReruns(testcase)
    retriedCount += rerunsCount

    // a test that passed on a rerun of Maven Surefire is flaky too (the check_retries ones are marked above)
    if (
      !testcase.flaky &&
      countElements(testcase, flakyRerunElements) > 0 &&
      attemptRank(testcase) === AttemptRank.Passed
    ) {
      testcase.flaky = true
      flakyCount++
    }

    // With annotate_flaky, a flaky test (failed, then passed on a retry) is one warning with the failure of its last
    // failed attempt, like a test that never passed is one failure with the failure of its last attempt.
    const flakyIssue: TestCaseIssue | null =
      annotateFlaky && testcase.flaky === true ? lastFailedAttempt(testcase) : null
    const isFlaky = (reportFlaky || annotateFlaky) && testcase.flaky === true

    // If this isn't reported as a failure and processing all passed tests
    // isn't enabled, then skip the rest of the processing.
    // Exception: if the test has reruns, always process it to track retries
    // Exception: skipped tests are processed on their own if `includeSkipped` is enabled
    if (annotationLevel !== 'failure' && !includePassed && !(includeSkipped && skip) && rerunsCount === 0 && !isFlaky) {
      continue
    }

    // Handle multiple failures/errors or single case (success/skip).
    const issuesToProcess = issues.length > 0 ? issues : [flakyIssue] // Process at least once for non-failure cases

    for (let failureIndex = 0; failureIndex < issuesToProcess.length; failureIndex++) {
      // keep counting test cases past the annotations limit, only stop creating annotations
      if (limit >= 0 && limitCount(annotations, includePassed) >= limit) break

      const issue = issuesToProcess[failureIndex]

      const annotation = await createTestCaseAnnotation(
        testcase,
        issue,
        failureIndex,
        issues.length,
        suiteName,
        suiteFile,
        suiteLine,
        breadCrumb,
        testTime,
        skip,
        success,
        flakyIssue ? 'warning' : annotationLevel,
        rerunsCount,
        annotateNotice,
        failed,
        excludeSources,
        checkTitleTemplate,
        testFilesPrefix,
        transformer,
        followSymlink,
        truncateStackTraces,
        resolveIgnoreClassname
      )

      annotations.push(annotation)
    }
  }

  const failedCount = testCaseFailedCount // Use test case count, not annotation count
  const passedCount = totalCount - failedCount - skippedCount
  return {
    totalCount,
    skippedCount,
    failedCount,
    passedCount,
    retriedCount,
    flakyCount,
    time,
    annotations
  }
}

function testCaseLogLine({path, start_line, message, time}: Annotation): string {
  return `   🧪 - ${path}:${start_line} | ${message.split('\n', 1)[0]}${time > 0 ? ` ${time}s` : ''}`
}

/**
 * Copyright 2020 ScaCap
 * https://github.com/ScaCap/action-surefire-report/blob/master/utils.js#L113
 *
 * Modification Copyright 2022 Mike Penz
 * https://github.com/mikepenz/action-junit-report/
 */
export async function parseTestReports(
  checkName: string,
  summary: string,
  reportPaths: string,
  suiteRegex: string, // no-op
  includePassed = false,
  annotateNotice = false,
  checkRetries = false,
  excludeSources: string[],
  checkTitleTemplate: string | undefined = undefined,
  breadCrumbDelimiter: string,
  testFilesPrefix = '',
  transformer: Transformer[] = [],
  followSymlink = false,
  annotationsLimit = -1,
  truncateStackTraces = true,
  failOnParseError = false,
  resolveIgnoreClassname = false,
  includeSkipped = false,
  excludeReportPaths: string[] = [],
  maxTestCases = -1,
  reportFlaky = false,
  annotateFlaky = false,
  timeDecimalSeparator: DecimalSeparator = '.'
): Promise<TestResult> {
  core.debug(`Process test report for: ${reportPaths} (${checkName})`)
  const files = await glob(reportPaths, {follow: followSymlink, ignore: excludeReportPaths})
  const globalAnnotations: Annotation[] = []
  const testResults: ActualTestResult[] = []
  let totalCount = 0
  let skipped = 0
  let failed = 0
  let passed = 0
  let retried = 0
  let flaky = 0
  let time = 0
  let foundFiles = 0
  const budget: ParseBudget = {remaining: maxTestCases, truncated: false}
  try {
    for (const file of files) {
      foundFiles++
      if (budget.remaining === 0) {
        // limit reached: do not even read the remaining files
        budget.truncated = true
        continue
      }
      core.debug(`Parsing report file: ${file}`)

      const testResult = await parseFile(
        file,
        suiteRegex,
        includePassed,
        annotateNotice,
        checkRetries,
        excludeSources,
        checkTitleTemplate,
        breadCrumbDelimiter,
        testFilesPrefix,
        transformer,
        followSymlink,
        annotationsLimit,
        truncateStackTraces,
        failOnParseError,
        globalAnnotations,
        resolveIgnoreClassname,
        includeSkipped,
        budget,
        reportFlaky,
        annotateFlaky,
        timeDecimalSeparator
      )

      if (!testResult) continue
      const {
        totalCount: c,
        skippedCount: s,
        failedCount: f,
        passedCount: p,
        retriedCount: r,
        flakyCount: fl,
        time: t
      } = testResult
      totalCount += c
      skipped += s
      failed += f
      passed += p
      retried += r
      flaky += fl
      time += t
      testResults.push(testResult)
    }
  } finally {
    // also when parsing fails, to see how far it got
    logInfo(globalAnnotations.map(testCaseLogLine))
  }

  if (budget.truncated) {
    core.warning(
      `⚠️ 'max_test_cases' (${maxTestCases}) reached for '${reportPaths}': remaining test cases were not parsed, totals and conclusion may be incomplete`
    )
  }

  return {
    checkName,
    summary,
    totalCount,
    skipped,
    failed,
    passed,
    retried,
    flaky,
    time,
    foundFiles,
    globalAnnotations,
    testResults
  }
}

/**
 * Escape emoji sequences.
 */
export function escapeEmoji(input: string): string {
  const regex =
    /[\u{1f300}-\u{1f5ff}\u{1f900}-\u{1f9ff}\u{1f600}-\u{1f64f}\u{1f680}-\u{1f6ff}\u{2600}-\u{26ff}\u{2700}-\u{27bf}\u{1f1e6}-\u{1f1ff}\u{1f191}-\u{1f251}\u{1f004}\u{1f0cf}\u{1f170}-\u{1f171}\u{1f17e}-\u{1f17f}\u{1f18e}\u{3030}\u{2b50}\u{2b55}\u{2934}-\u{2935}\u{2b05}-\u{2b07}\u{2b1b}-\u{2b1c}\u{3297}\u{3299}\u{303d}\u{00a9}\u{00ae}\u{2122}\u{23f3}\u{24c2}\u{23e9}-\u{23ef}\u{25b6}\u{23f8}-\u{23fa}]/gu
  return input.replace(regex, ``) // replace emoji with empty string (\\u${(match.codePointAt(0) || "").toString(16)})
}
