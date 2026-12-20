#!/usr/bin/env node
// Summarize the V8 .cpuprofile files of a directory: top functions by self time.
// Usage: node benchmarks/profile-summary.mjs <dir|file> [top=25]
import fs from 'node:fs'
import path from 'node:path'

const [target, topArg] = process.argv.slice(2)
if (!target) {
  console.error('usage: profile-summary.mjs <dir|file> [top]')
  process.exit(2)
}
const top = Number(topArg || 25)
const files = fs.statSync(target).isDirectory()
  ? fs.readdirSync(target).filter(f => f.endsWith('.cpuprofile')).map(f => path.join(target, f))
  : [target]

const self = new Map()
let total = 0
for (const file of files) {
  const profile = JSON.parse(fs.readFileSync(file, 'utf8'))
  const nodes = new Map(profile.nodes.map(n => [n.id, n]))
  for (let i = 0; i < profile.samples.length; i++) {
    const node = nodes.get(profile.samples[i])
    const dt = (profile.timeDeltas[i] || 0) / 1000
    const cf = node.callFrame
    const name = `${cf.functionName || '(anonymous)'} ${path.basename(cf.url || '')}:${cf.lineNumber + 1}`
    self.set(name, (self.get(name) || 0) + dt)
    total += dt
  }
}
console.log(`total sampled: ${total.toFixed(0)} ms`)
for (const [name, ms] of [...self].sort((a, b) => b[1] - a[1]).slice(0, top)) {
  console.log(`${ms.toFixed(0).padStart(8)} ms ${((ms / total) * 100).toFixed(1).padStart(5)}%  ${name}`)
}
