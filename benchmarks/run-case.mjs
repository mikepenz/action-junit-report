// Child process of the benchmark: runs the bundled action entry and records resource usage on exit.
// Usage: node run-case.mjs <entry> <metrics-file>
import fs from 'node:fs'
import {pathToFileURL} from 'node:url'

const [entry, metricsFile] = process.argv.slice(2)
const started = performance.now() // since process start (includes node boot), timeOrigin based

process.on('exit', code => {
  const usage = process.resourceUsage()
  fs.writeFileSync(
    metricsFile,
    JSON.stringify({
      exitCode: code,
      elapsedMs: performance.now(),
      runMs: performance.now() - started,
      maxRssKb: usage.maxRSS, // kilobytes (libuv normalizes macOS bytes)
      userMs: usage.userCPUTime / 1000,
      sysMs: usage.systemCPUTime / 1000
    })
  )
})

await import(pathToFileURL(entry).href)
