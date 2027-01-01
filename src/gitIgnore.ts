import * as core from '@actions/core'
import {execFile} from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as pathHelper from 'path'
import {promisify} from 'util'

const execFileAsync = promisify(execFile)

let emptyRepository: Promise<string> | undefined

/** Runs git outside of the workspace, so no program is looked up in it */
async function git(cwd: string, args: string[], input = ''): Promise<string> {
  const env = {...process.env}
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  const running = execFileAsync('git', args, {cwd, env, timeout: 10_000, maxBuffer: 16 * 1024 * 1024})
  running.child.stdin?.on('error', () => {}) // git can end before it read all of the input
  running.child.stdin?.end(input)
  return (await running).stdout
}

async function createEmptyRepository(): Promise<string> {
  const directory = await fs.promises.mkdtemp(pathHelper.join(process.env.RUNNER_TEMP || os.tmpdir(), 'junit-ignore-'))
  await git(directory, ['init', '-q', '--template=', directory])
  return directory
}

/**
 * The paths which the `.gitignore` files of the workspace cover, none of them if git can't tell.
 *
 * git is run with an empty repository of its own: the config of the workspace's `.git` can name commands to run, so it
 * is never read. The workspace therefore doesn't have to be a repository, and a committed file counts as ignored too.
 */
export async function findIgnored(workspace: string, paths: string[]): Promise<Set<string>> {
  try {
    emptyRepository ??= createEmptyRepository()
    const directory = await emptyRepository
    const root = pathHelper.resolve(workspace)
    const repository = ['-C', root, '--git-dir', pathHelper.join(directory, '.git'), '--work-tree', root]
    const input = paths.map(path => `${path}\0`).join('')
    const output = await git(directory, [...repository, 'check-ignore', '--no-index', '--stdin', '-z'], input)
    return new Set(output.split('\0').filter(Boolean))
  } catch (error: unknown) {
    // git ends with 1 if none of the paths is ignored
    if ((error as {code?: unknown}).code !== 1) core.debug(`Could not check for ignored files: ${error}`)
    return new Set()
  }
}
