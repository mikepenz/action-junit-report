// Scenario definitions + deterministic fixture generation for the pressure benchmarks.
import fs from 'node:fs'
import path from 'node:path'

export const SIZES = {'1k': 1_000, '10k': 10_000, '100k': 100_000, '250k': 250_000}

// seeded PRNG (mulberry32) so fixtures are byte-identical across machines
export function rng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

function stack(cls, i, lines = 6) {
  const simple = cls.split('.').pop()
  let out = `java.lang.AssertionError: expected:<${i}> but was:<${i + 1}>`
  for (let l = 0; l < lines; l++) out += `\n\tat ${cls}.method${l}(${simple}.java:${10 + ((i + l * 7) % 300)})`
  return out
}

/**
 * A scenario writes its fixtures below `dir` and returns the inputs for the action.
 * `dir` is empty (the runner wipes it), everything has to be deterministic.
 */
export const SCENARIOS = {
  'pass-heavy': {
    description: '1% failures, a single report file',
    generate(dir, n) {
      const r = rng(1)
      const f = fs.openSync(path.join(dir, 'TEST-pass-heavy.xml'), 'w')
      fs.writeSync(f, `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n<testsuite name="pass-heavy" tests="${n}">\n`)
      for (let i = 0; i < n; i++) {
        const cls = `com.example.pkg${i % 50}.Class${i % 400}`
        const t = (r() * 2).toFixed(3)
        if (i % 100 === 0) {
          fs.writeSync(f, `<testcase name="test${i}" classname="${cls}" time="${t}"><failure message="failed ${i}" type="AssertionError">${esc(stack(cls, i, 3))}</failure></testcase>\n`)
        } else {
          fs.writeSync(f, `<testcase name="test${i}" classname="${cls}" time="${t}"/>\n`)
        }
      }
      fs.writeSync(f, '</testsuite>\n</testsuites>\n')
      fs.closeSync(f)
      return {report_paths: path.join(dir, '*.xml')}
    }
  },
  'fail-heavy': {
    description: '30% failures with multi-line stack traces (file:line resolution, many annotations)',
    generate(dir, n) {
      const r = rng(2)
      const f = fs.openSync(path.join(dir, 'TEST-fail-heavy.xml'), 'w')
      fs.writeSync(f, `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n<testsuite name="fail-heavy" tests="${n}">\n`)
      for (let i = 0; i < n; i++) {
        const cls = `com.example.pkg${i % 50}.Class${i % 400}`
        const t = (r() * 2).toFixed(3)
        if (r() < 0.3) {
          fs.writeSync(f, `<testcase name="test${i}" classname="${cls}" time="${t}"><failure message="failed ${i}" type="AssertionError"><![CDATA[${stack(cls, i, 12)}]]></failure></testcase>\n`)
        } else if (r() < 0.02) {
          fs.writeSync(f, `<testcase name="test${i}" classname="${cls}" time="${t}"><skipped/></testcase>\n`)
        } else {
          fs.writeSync(f, `<testcase name="test${i}" classname="${cls}" time="${t}"/>\n`)
        }
      }
      fs.writeSync(f, '</testsuite>\n</testsuites>\n')
      fs.closeSync(f)
      return {report_paths: path.join(dir, '*.xml')}
    }
  },
  'many-classes': {
    description: 'failures over thousands of distinct classes, resolved against a generated source tree (path resolution)',
    generate(dir, n) {
      const r = rng(3)
      const classes = Math.min(Math.max(Math.floor(n / 20), 50), 2_000)
      const workspace = path.join(dir, 'workspace')
      // a source tree to search: nested dirs, a few files per class, decoys in excluded dirs
      for (let c = 0; c < classes; c++) {
        const d = path.join(workspace, 'src', `module${c % 20}`, `pkg${c % 37}`)
        fs.mkdirSync(d, {recursive: true})
        fs.writeFileSync(path.join(d, `Class${c}.java`), '// source\n')
        if (c % 5 === 0) {
          const b = path.join(workspace, 'build', `module${c % 20}`)
          fs.mkdirSync(b, {recursive: true})
          fs.writeFileSync(path.join(b, `Class${c}.java`), '// build copy\n')
        }
      }
      const reports = path.join(dir, 'reports')
      fs.mkdirSync(reports)
      const f = fs.openSync(path.join(reports, 'TEST-many-classes.xml'), 'w')
      fs.writeSync(f, `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n<testsuite name="many-classes" tests="${n}">\n`)
      for (let i = 0; i < n; i++) {
        const c = i % classes
        const cls = `com.example.module${c % 20}.pkg${c % 37}.Class${c}`
        const t = (r() * 2).toFixed(3)
        if (i % 7 === 0) {
          fs.writeSync(f, `<testcase name="test${i}" classname="${cls}" time="${t}"><failure message="failed ${i}">${esc(stack(cls, i, 4))}</failure></testcase>\n`)
        } else {
          fs.writeSync(f, `<testcase name="test${i}" classname="${cls}" time="${t}"/>\n`)
        }
      }
      fs.writeSync(f, '</testsuite>\n</testsuites>\n')
      fs.closeSync(f)
      return {report_paths: path.join(reports, '*.xml'), workspace}
    }
  },
  'many-files': {
    description: 'tests spread over many report files with nested suites',
    generate(dir, n) {
      const r = rng(4)
      const files = Math.min(1000, Math.max(10, Math.floor(n / 20)))
      const per = Math.ceil(n / files)
      let i = 0
      for (let fi = 0; fi < files && i < n; fi++) {
        const f = fs.openSync(path.join(dir, `TEST-module${fi}.xml`), 'w')
        fs.writeSync(f, `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n<testsuite name="module${fi}">\n`)
        const suites = 3
        for (let s = 0; s < suites; s++) {
          fs.writeSync(f, `<testsuite name="group${s}">\n`)
          for (let k = 0; k < per / suites && i < n; k++, i++) {
            const cls = `com.example.module${fi}.Group${s}Test`
            const t = (r() * 2).toFixed(3)
            if (r() < 0.05) {
              fs.writeSync(f, `<testcase name="test${i}" classname="${cls}" time="${t}"><failure message="failed ${i}">${esc(stack(cls, i, 3))}</failure></testcase>\n`)
            } else {
              fs.writeSync(f, `<testcase name="test${i}" classname="${cls}" time="${t}"/>\n`)
            }
          }
          fs.writeSync(f, '</testsuite>\n')
        }
        fs.writeSync(f, '</testsuite>\n</testsuites>\n')
        fs.closeSync(f)
      }
      return {report_paths: path.join(dir, '*.xml')}
    }
  },
  retries: {
    description: 'retried and flaky tests (check_retries, surefire rerun elements)',
    generate(dir, n) {
      const r = rng(5)
      const f = fs.openSync(path.join(dir, 'TEST-retries.xml'), 'w')
      fs.writeSync(f, `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n<testsuite name="retries" tests="${n}">\n`)
      for (let i = 0; i < n; i++) {
        const cls = `com.example.Retry${i % 200}`
        const t = (r() * 2).toFixed(3)
        const kind = r()
        if (kind < 0.05) {
          // surefire flaky: failed runs, then passed
          fs.writeSync(f, `<testcase name="test${i}" classname="${cls}" time="${t}"><flakyFailure message="flaky ${i}" type="E">${esc(stack(cls, i, 3))}</flakyFailure></testcase>\n`)
        } else if (kind < 0.07) {
          fs.writeSync(f, `<testcase name="test${i}" classname="${cls}" time="${t}"><failure message="stuck ${i}">${esc(stack(cls, i, 3))}</failure><rerunFailure message="again ${i}">${esc(stack(cls, i, 2))}</rerunFailure></testcase>\n`)
        } else if (kind < 0.12) {
          // duplicated attempts: failure(s), then a pass (check_retries merges them)
          fs.writeSync(f, `<testcase name="test${i}" classname="${cls}" time="${t}"><failure message="try1 ${i}">${esc(stack(cls, i, 3))}</failure></testcase>\n`)
          fs.writeSync(f, `<testcase name="test${i}" classname="${cls}" time="${t}"/>\n`)
        } else {
          fs.writeSync(f, `<testcase name="test${i}" classname="${cls}" time="${t}"/>\n`)
        }
      }
      fs.writeSync(f, '</testsuite>\n</testsuites>\n')
      fs.closeSync(f)
      return {report_paths: path.join(dir, '*.xml'), check_retries: 'true', flaky_summary: 'true'}
    }
  },
  'big-output': {
    description: 'few failures with very large (multi-MB) output, for memory',
    generate(dir, n) {
      const r = rng(6)
      const failures = Math.min(20, Math.max(3, Math.floor(n / 5000)))
      const outputBytes = 2_000_000
      const f = fs.openSync(path.join(dir, 'TEST-big-output.xml'), 'w')
      fs.writeSync(f, `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n<testsuite name="big-output" tests="${n}">\n`)
      const line = 'INFO some log output line that repeats many times (File.java:42) 0123456789\n'
      const blob = line.repeat(Math.ceil(outputBytes / line.length))
      for (let i = 0; i < n; i++) {
        const cls = `com.example.Big${i % 30}`
        const t = (r() * 2).toFixed(3)
        if (i % Math.floor(n / failures) === 0) {
          fs.writeSync(f, `<testcase name="test${i}" classname="${cls}" time="${t}"><failure message="failed ${i}"><![CDATA[${blob}]]></failure></testcase>\n`)
        } else {
          fs.writeSync(f, `<testcase name="test${i}" classname="${cls}" time="${t}"/>\n`)
        }
      }
      fs.writeSync(f, '</testsuite>\n</testsuites>\n')
      fs.closeSync(f)
      return {report_paths: path.join(dir, '*.xml')}
    }
  },
  'captured-output': {
    description: 'mostly output and properties, like the reports of Maven Surefire',
    generate(dir, n) {
      const r = rng(7)
      const files = Math.min(200, Math.floor(n / 20))
      const per = n / files
      const line = 'INFO some log output [main] <system-out> & more (File.java:42) 0123456789\n'
      let properties = '<properties>\n'
      for (let p = 0; p < 100; p++) properties += `<property name="property${p}" value="${`/path/to/lib${p}.jar:`.repeat(50)}&#10;"/>\n`
      properties += '</properties>\n'
      for (let fi = 0; fi < files; fi++) {
        let xml = `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="com.example.Output${fi}Test" tests="${per}">\n${properties}`
        for (let k = 0; k < per; k++) {
          const i = fi * per + k
          const cls = `com.example.Output${fi}Test`
          const failure = i % 100 === 0 ? `<failure message="failed ${i}"><![CDATA[<system-out>${stack(cls, i, 3)}</system-out>]]></failure>\n` : ''
          const output = i % 3 === 0 ? esc(line.repeat(5)) : `<![CDATA[${line.repeat(5)}]]>`
          xml += `<testcase name="test${i}" classname="${cls}" time="${(r() * 2).toFixed(3)}">\n${failure}<system-out>${output}</system-out>\n<system-err>${output}</system-err>\n</testcase>\n`
        }
        fs.writeFileSync(path.join(dir, `TEST-output${fi}.xml`), `${xml}</testsuite>\n`)
      }
      return {report_paths: path.join(dir, '*.xml')}
    }
  },
  'surefire-like': {
    description: 'the shape of real Maven Surefire reports: many ~250 KB files, almost all of it properties and output',
    generate(dir, n) {
      const r = rng(11)
      // 100k tests are 848 files, as in a real multi-module build (~220 MB of reports)
      const files = Math.max(1, Math.round((n / 100_000) * 848))
      const per = Math.max(1, Math.round(n / files))
      const line = '2026-12-24 10:15:42.123 INFO  [main] c.e.service.SomeService - handled request id=12345 status=OK <ok> & done\n'
      let properties = '<properties>\n'
      for (let p = 0; p < 150; p++) {
        const size = p === 3 || p === 4 ? 30_000 : p % 10 === 0 ? 400 : 40 // the class paths are the big ones
        properties += `<property name="prop.${p}" value="${`/home/runner/.m2/lib${p}.jar:`.repeat(Math.ceil(size / 30)).slice(0, size)}"/>\n`
      }
      properties += '</properties>\n'
      for (let fi = 0; fi < files; fi++) {
        const cls = `com.example.Surefire${fi}Test`
        let xml = `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="${cls}" tests="${per}">\n${properties}`
        for (let k = 0; k < per; k++) {
          const i = fi * per + k
          const failure = i % 50 === 0 ? `<failure message="failed ${i}" type="java.lang.AssertionError"><![CDATA[${stack(cls, i, 6)}]]></failure>\n` : ''
          const body = line.repeat(14)
          const output = i % 4 === 0 ? esc(body) : `<![CDATA[${body}]]>`
          xml += `<testcase name="test${i}" classname="${cls}" time="${(r() * 2).toFixed(3)}">\n${failure}<system-out>${output}</system-out>\n</testcase>\n`
        }
        fs.writeFileSync(path.join(dir, `TEST-${cls}.xml`), `${xml}</testsuite>\n`)
      }
      return {report_paths: path.join(dir, '*.xml')}
    }
  }
}

/** Input profiles: INPUT_* values on top of the defaults of action.yml. */
export const PROFILES = {
  default: {},
  'all-in': {
    include_passed: 'true',
    detailed_summary: 'true',
    flaky_summary: 'true',
    check_retries: 'true',
    failed_summary_logs: 'true',
    include_time_in_summary: 'true',
    comment: 'true'
  },
  // a high limit: the annotations are still all created, but the limit bookkeeping (counting while parsing) runs
  limited: {annotations_limit: '1000000'}
}

/** Profiles that only apply to some scenarios (the others would not exercise anything different). */
export const PROFILE_SCENARIOS = {
  limited: ['fail-heavy', 'many-files', 'retries']
}
