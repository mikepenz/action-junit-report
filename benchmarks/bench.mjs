#!/usr/bin/env node
// Pressure benchmarks: runs the bundled action (dist/index.js) against generated JUnit fixtures and records
// wall time, peak RSS, CPU and a digest of every output (stdout, outputs, step summary, GitHub API requests).
// The digests are the exact-behavior gate for optimizations, see benchmarks/README.md.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import {spawn} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {SCENARIOS, PROFILES, PROFILE_SCENARIOS, SIZES} from './scenarios.mjs'
import {startMockGitHub} from './mock-github.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')

// ---------------------------------------------------------------- args
function parseArgs(argv) {
  const opts = {
    sizes: ['1k', '10k', '100k'],
    scenarios: Object.keys(SCENARIOS),
    profiles: Object.keys(PROFILES),
    runs: undefined,
    warmup: 1,
    entry: path.join(root, 'dist', 'index.js'),
    label: 'run',
    compare: undefined,
    baseline: undefined,
    updateDigests: false,
    profile: false,
    summaryFile: undefined,
    keepOutput: undefined,
    versus: undefined
  }
  const list = v => v.split(',').filter(Boolean)
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => argv[++i]
    if (a === '--sizes') opts.sizes = list(next())
    else if (a === '--scenarios') opts.scenarios = list(next())
    else if (a === '--profiles') opts.profiles = list(next())
    else if (a === '--runs') opts.runs = Number(next())
    else if (a === '--warmup') opts.warmup = Number(next())
    else if (a === '--entry') opts.entry = path.resolve(next())
    else if (a === '--label') opts.label = next()
    else if (a === '--compare') opts.compare = path.resolve(next())
    else if (a === '--baseline') opts.baseline = path.resolve(next())
    else if (a === '--update-digests') opts.updateDigests = true
    else if (a === '--profile') opts.profile = true
    else if (a === '--summary-file') opts.summaryFile = path.resolve(next())
    else if (a === '--versus') opts.versus = path.resolve(next())
    else if (a === '--keep-output') opts.keepOutput = path.resolve(next())
    else if (a === '--help' || a === '-h') {
      console.log(fs.readFileSync(path.join(here, 'README.md'), 'utf8'))
      process.exit(0)
    } else throw new Error(`Unknown argument: ${a}`)
  }
  for (const s of opts.sizes) if (!(s in SIZES)) throw new Error(`Unknown size '${s}' (${Object.keys(SIZES)})`)
  for (const s of opts.scenarios) if (!(s in SCENARIOS)) throw new Error(`Unknown scenario '${s}'`)
  for (const s of opts.profiles) if (!(s in PROFILES)) throw new Error(`Unknown profile '${s}'`)
  return opts
}

// ---------------------------------------------------------------- action.yml defaults
function readActionDefaults() {
  const lines = fs.readFileSync(path.join(root, 'action.yml'), 'utf8').split('\n')
  const defaults = {}
  let inInputs = false
  let current
  for (const line of lines) {
    if (/^inputs:/.test(line)) inInputs = true
    else if (/^\S/.test(line)) inInputs = false
    if (!inInputs) continue
    const name = line.match(/^ {2}([A-Za-z_]+):\s*$/)
    if (name) current = name[1]
    const def = line.match(/^ {4}default:\s*(.*)$/)
    if (def && current) {
      let v = def[1].trim()
      if (v.startsWith('${{')) continue // runner expressions, not applicable here
      v = v.replace(/^'(.*)'$/, '$1').replace(/^"(.*)"$/, '$1')
      defaults[current] = v
    }
  }
  return defaults
}

// ---------------------------------------------------------------- fixtures
const generatorStamp = crypto
  .createHash('sha256')
  .update(fs.readFileSync(path.join(here, 'scenarios.mjs')))
  .digest('hex')
  .slice(0, 16)

function ensureFixture(scenario, size) {
  const dir = path.join(here, '.fixtures', `${scenario}-${size}`)
  const stampFile = path.join(dir, '.stamp.json')
  if (fs.existsSync(stampFile)) {
    const stamp = JSON.parse(fs.readFileSync(stampFile, 'utf8'))
    if (stamp.generator === generatorStamp) return {dir, inputs: stamp.inputs}
  }
  fs.rmSync(dir, {recursive: true, force: true})
  fs.mkdirSync(dir, {recursive: true})
  const started = Date.now()
  const inputs = SCENARIOS[scenario].generate(dir, SIZES[size])
  fs.writeFileSync(stampFile, JSON.stringify({generator: generatorStamp, inputs}))
  console.error(`generated ${scenario}-${size} in ${Date.now() - started}ms`)
  return {dir, inputs}
}

// ---------------------------------------------------------------- one run
const sha = data => crypto.createHash('sha256').update(data).digest('hex')

async function runOnce(opts, fixture, inputs, label) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ajr-bench-'))
  const tmpReal = fs.realpathSync(tmp)
  const normalize = s =>
    s
      .split(tmpReal)
      .join('<TMP>')
      .split(tmp)
      .join('<TMP>')
      .split(root)
      .join('<ROOT>')
      .replace(/ghadelimiter_[0-9a-f-]{36}/g, 'ghadelimiter_<UUID>') // random file command delimiter of @actions/core
      .replace(/^::(stop-commands::)?[0-9a-f-]{36}(::)?$/gm, '::$1<TOKEN>$2') // random token of the log blocks
  const outputFile = path.join(tmp, 'github_output')
  const summaryFile = path.join(tmp, 'step_summary')
  const eventFile = path.join(tmp, 'event.json')
  const metricsFile = path.join(tmp, 'metrics.json')
  fs.writeFileSync(outputFile, '')
  fs.writeFileSync(summaryFile, '')
  fs.writeFileSync(
    eventFile,
    JSON.stringify({
      pull_request: {number: 7, html_url: 'https://github.com/bench/repo/pull/7', head: {sha: 'b'.repeat(40)}}
    })
  )

  const mock = await startMockGitHub(normalize)
  const {workspace, ...actionInputs} = inputs
  const env = {
    PATH: process.env.PATH,
    HOME: tmp,
    RUNNER_TEMP: tmp,
    GITHUB_WORKSPACE: workspace || fixture.dir,
    GITHUB_OUTPUT: outputFile,
    GITHUB_STEP_SUMMARY: summaryFile,
    GITHUB_EVENT_PATH: eventFile,
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_REPOSITORY: 'bench/repo',
    GITHUB_SHA: 'a'.repeat(40),
    GITHUB_REF: 'refs/pull/7/merge',
    GITHUB_API_URL: `http://127.0.0.1:${mock.port}`,
    GITHUB_SERVER_URL: 'https://github.com'
  }
  for (const [name, value] of Object.entries(actionInputs)) {
    env[`INPUT_${name.replace(/ /g, '_').toUpperCase()}`] = String(value)
  }

  const nodeArgs = []
  let profileDir
  if (opts.profile) {
    profileDir = path.join(here, 'profiles', label)
    fs.rmSync(profileDir, {recursive: true, force: true})
    fs.mkdirSync(profileDir, {recursive: true})
    nodeArgs.push('--cpu-prof', `--cpu-prof-dir=${profileDir}`, '--heap-prof', `--heap-prof-dir=${profileDir}`)
  }

  const out = {stdout: [], stderr: []}
  const started = process.hrtime.bigint()
  const child = spawn(process.execPath, [...nodeArgs, path.join(here, 'run-case.mjs'), opts.entry, metricsFile], {
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  child.stdout.on('data', c => out.stdout.push(c))
  child.stderr.on('data', c => out.stderr.push(c))
  const code = await new Promise(resolve => child.on('close', (c, sig) => resolve(c ?? `signal:${sig}`)))
  const wallMs = Number(process.hrtime.bigint() - started) / 1e6

  let metrics
  try {
    metrics = JSON.parse(fs.readFileSync(metricsFile, 'utf8'))
  } catch {
    metrics = undefined // crashed (e.g. out of memory) before the exit hook
  }
  // The order of the glob results is not deterministic (async directory walk), and `resolvePath` logs each candidate it
  // inspects as a debug line. The resolved path is the same (excluded candidates are skipped), so these lines are the
  // one part of the log that is left out of the digest. Debug lines are hidden on runners unless step debug is on.
  const stdout = normalize(Buffer.concat(out.stdout).toString('utf8'))
    .split('\n')
    .filter(line => !line.startsWith('::debug::Matched file: '))
    .join('\n')
  const stderr = normalize(Buffer.concat(out.stderr).toString('utf8'))
  const outputs = normalize(fs.readFileSync(outputFile, 'utf8'))
  const summary = normalize(fs.readFileSync(summaryFile, 'utf8'))
  const api = mock.digest()
  const requests = mock.stats.requests
  await mock.close()
  if (opts.keepOutput) {
    // normalized outputs of every run, to diff the runs of an unstable case
    fs.mkdirSync(opts.keepOutput, {recursive: true})
    const base = path.join(opts.keepOutput, `${label}-${Date.now()}`)
    fs.writeFileSync(`${base}.stdout`, stdout)
    fs.writeFileSync(`${base}.outputs`, outputs)
    fs.writeFileSync(`${base}.summary`, summary)
  }
  fs.rmSync(tmp, {recursive: true, force: true})

  const parts = {
    exit: String(code),
    stdout: sha(stdout),
    stderr: sha(stderr),
    outputs: sha(outputs),
    summary: sha(summary),
    api
  }
  return {
    wallMs,
    maxRssMb: metrics ? metrics.maxRssKb / 1024 : undefined,
    cpuMs: metrics ? metrics.userMs + metrics.sysMs : undefined,
    exit: code,
    parts,
    digest: sha(JSON.stringify(parts)),
    sizes: {stdout: stdout.length, outputs: outputs.length, summary: summary.length, requests},
    ...(stderr.length ? {stderrHead: stderr.slice(0, 300)} : {})
  }
}

// ---------------------------------------------------------------- stats / report
const median = a => {
  const s = a.filter(x => x !== undefined).sort((x, y) => x - y)
  if (!s.length) return undefined
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
const fmtS = ms => (ms === undefined ? 'n/a' : `${(ms / 1000).toFixed(2)}s`)
const fmtMb = mb => (mb === undefined ? 'n/a' : `${Math.round(mb)} MB`)
const delta = (now, before) => {
  if (now === undefined || before === undefined || before === 0) return ''
  const d = ((now - before) / before) * 100
  return ` (${d >= 0 ? '+' : ''}${d.toFixed(0)}%)`
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const defaults = readActionDefaults()
  const results = []
  const baseline = opts.baseline ? JSON.parse(fs.readFileSync(opts.baseline, 'utf8')) : undefined
  const reference = opts.compare ? JSON.parse(fs.readFileSync(opts.compare, 'utf8')) : undefined

  if (!fs.existsSync(opts.entry)) throw new Error(`Entry not found: ${opts.entry} (npm run build && npm run package)`)
  console.error(`entry: ${opts.entry}\nnode: ${process.version}  cpus: ${os.cpus().length} (${os.cpus()[0].model})`)

  for (const scenario of opts.scenarios) {
    for (const size of opts.sizes) {
      const fixture = ensureFixture(scenario, size)
      for (const profile of opts.profiles) {
        if (PROFILE_SCENARIOS[profile] && !PROFILE_SCENARIOS[profile].includes(scenario)) continue
        const key = `${scenario}/${size}/${profile}`
        const runs = opts.profile ? 1 : (opts.runs ?? (SIZES[size] >= 100_000 ? 3 : 5))
        const warmup = opts.profile ? 0 : opts.warmup
        const inputs = {
          ...defaults,
          token: 'bench-token',
          check_name: `Bench ${scenario}`,
          ...PROFILES[profile],
          ...fixture.inputs
        }
        const samples = []
        const versusSamples = []
        for (let i = 0; i < warmup + runs; i++) {
          // with --versus both bundles run alternately, so they see the same noise of a busy machine
          const sample = await runOnce(opts, fixture, inputs, key.replace(/\//g, '-'))
          if (i >= warmup) samples.push(sample)
          console.error(`  ${key} #${i + 1}${i < warmup ? ' (warmup)' : ''}: ${fmtS(sample.wallMs)} ${fmtMb(sample.maxRssMb)} exit=${sample.exit}`)
          if (opts.versus) {
            const other = await runOnce({...opts, entry: opts.versus, keepOutput: undefined}, fixture, inputs, key.replace(/\//g, '-'))
            if (i >= warmup) versusSamples.push(other)
            console.error(`  ${key} #${i + 1} versus: ${fmtS(other.wallMs)} ${fmtMb(other.maxRssMb)} exit=${other.exit}`)
          }
        }
        const digests = new Set(samples.map(s => s.digest))
        const entry = {
          key,
          scenario,
          size,
          profile,
          runs: samples.length,
          wallMs: median(samples.map(s => s.wallMs)),
          wallMinMs: Math.min(...samples.map(s => s.wallMs)),
          wallMaxMs: Math.max(...samples.map(s => s.wallMs)),
          maxRssMb: median(samples.map(s => s.maxRssMb)),
          cpuMs: median(samples.map(s => s.cpuMs)),
          exit: samples[0].exit,
          digest: samples[0].digest,
          deterministic: digests.size === 1,
          unstableParts: Object.keys(samples[0].parts).filter(k => new Set(samples.map(s => s.parts[k])).size > 1),
          parts: samples[0].parts,
          sizes: samples[0].sizes,
          ...(samples[0].stderrHead ? {stderrHead: samples[0].stderrHead} : {}),
          ...(opts.versus
            ? {
                versus: {
                  wallMs: median(versusSamples.map(s => s.wallMs)),
                  wallMinMs: Math.min(...versusSamples.map(s => s.wallMs)),
                  maxRssMb: median(versusSamples.map(s => s.maxRssMb)),
                  cpuMs: median(versusSamples.map(s => s.cpuMs)),
                  exit: versusSamples[0].exit,
                  digest: versusSamples[0].digest,
                  sameOutput: new Set(versusSamples.map(s => s.digest)).size === 1 && versusSamples[0].digest === samples[0].digest
                }
              }
            : {})
        }
        results.push(entry)
      }
    }
  }

  // ------------------------------------------------------------ verdicts
  let failed = false
  const notes = []
  for (const r of results) {
    if (!r.deterministic) {
      failed = true
      notes.push(`❌ ${r.key}: outputs differ between runs (non-deterministic: ${r.unstableParts.join(', ')}), the digest can't gate behavior`)
    }
    if (r.versus && !r.versus.sameOutput) {
      failed = true
      notes.push(`❌ ${r.key}: output differs from the --versus bundle`)
    }
    const known = reference?.knownCrashes?.includes(r.key)
    if (r.exit !== 0) {
      notes.push(`${known ? 'ℹ️ known crash' : '⚠️'} ${r.key}: exit code ${r.exit}${r.stderrHead ? ` (${r.stderrHead.split('\n')[0]})` : ''}`)
    } else if (known) {
      notes.push(`🎉 ${r.key}: no longer crashes, move it into the digests with --update-digests`)
    }
    if (reference && !known) {
      const expected = reference.digests?.[r.key]
      if (!expected) {
        failed = true
        notes.push(`❌ ${r.key}: no reference digest in ${path.relative(root, opts.compare)}`)
      } else if (expected !== r.digest) {
        failed = true
        notes.push(`❌ ${r.key}: output digest changed (behavior differs from the reference)`)
      }
    }
  }

  // ------------------------------------------------------------ report
  const base = new Map((baseline?.results ?? []).map(r => [r.key, r]))
  const compared = Boolean(baseline || opts.versus)
  const header = compared
    ? '| scenario | size | inputs | wall (median, min–max) | Δ wall | CPU | Δ CPU | peak RSS | Δ RSS | digest |'
    : '| scenario | size | inputs | wall (median, min–max) | peak RSS | CPU | digest |'
  const sep = compared ? '|---|---|---|---|---|---|---|---|---|---|' : '|---|---|---|---|---|---|---|'
  const rows = results.map(r => {
    const b = r.versus ?? base.get(r.key)
    const wall = `${fmtS(r.wallMs)} (${fmtS(r.wallMinMs)}–${fmtS(r.wallMaxMs)})`
    const status = `${r.digest.slice(0, 8)}${r.deterministic ? '' : ' ⚠️ unstable'}${r.exit !== 0 ? ` exit ${r.exit}` : ''}${r.versus ? (r.versus.sameOutput ? ' = old' : ' ≠ old') : ''}`
    if (compared) {
      return `| ${r.scenario} | ${r.size} | ${r.profile} | ${wall} | ${delta(r.wallMs, b?.wallMs).trim() || '–'} | ${fmtS(r.cpuMs)} | ${delta(r.cpuMs, b?.cpuMs).trim() || '–'} | ${fmtMb(r.maxRssMb)} | ${delta(r.maxRssMb, b?.maxRssMb).trim() || '–'} | ${status} |`
    }
    return `| ${r.scenario} | ${r.size} | ${r.profile} | ${wall} | ${fmtMb(r.maxRssMb)} | ${fmtS(r.cpuMs)} | ${status} |`
  })
  const meta = `Node ${process.version}, ${os.platform()}/${os.arch()}, ${os.cpus()[0].model}, ${os.cpus().length} cpus`
  const markdown = [`**${opts.label}** — ${meta}`, '', header, sep, ...rows, '', ...notes].join('\n')
  console.log(markdown)

  fs.mkdirSync(path.join(here, 'results'), {recursive: true})
  const resultFile = path.join(here, 'results', `${opts.label}.json`)
  fs.writeFileSync(resultFile, JSON.stringify({label: opts.label, meta, node: process.version, results}, null, 2))
  console.error(`results: ${path.relative(root, resultFile)}`)
  if (opts.summaryFile) fs.appendFileSync(opts.summaryFile, markdown + '\n')

  if (opts.updateDigests) {
    const file = path.join(here, 'digests.json')
    const current = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {digests: {}, knownCrashes: []}
    const crashes = new Set(current.knownCrashes ?? [])
    for (const r of results) {
      // a crash is not behavior to preserve: it is listed, not hashed
      if (r.exit !== 0) {
        crashes.add(r.key)
        delete current.digests[r.key]
      } else {
        crashes.delete(r.key)
        current.digests[r.key] = r.digest
      }
    }
    current.knownCrashes = [...crashes].sort()
    current.digests = Object.fromEntries(Object.entries(current.digests).sort(([a], [b]) => a.localeCompare(b)))
    fs.writeFileSync(file, JSON.stringify(current, null, 2) + '\n')
    console.error(`updated ${path.relative(root, file)}`)
  }
  if (failed) process.exitCode = 1
}

main().catch(error => {
  console.error(error)
  process.exit(2)
})
