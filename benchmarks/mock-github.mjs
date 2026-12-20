// Minimal GitHub API double: enough of the checks and issue comment endpoints for the action's publish paths.
// Hashes every request (method, normalized path, body) in order, so API behavior is part of the behavior digest.
import http from 'node:http'
import crypto from 'node:crypto'

export function startMockGitHub(normalize = s => s) {
  const hash = crypto.createHash('sha256')
  const log = {requests: 0, bytes: 0}
  let nextId = 1000
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      log.requests++
      log.bytes += body.length
      hash.update(`${req.method} ${req.url}\n`)
      hash.update(normalize(body.toString('utf8')))
      hash.update('\n')
      const send = (status, payload) => {
        const out = JSON.stringify(payload)
        res.writeHead(status, {'content-type': 'application/json', 'content-length': Buffer.byteLength(out)})
        res.end(out)
      }
      const url = req.url.split('?')[0]
      if (req.method === 'POST' && /\/check-runs$/.test(url)) return send(201, {id: nextId++})
      if (req.method === 'PATCH' && /\/check-runs\/\d+$/.test(url)) return send(200, {id: Number(url.split('/').pop())})
      if (req.method === 'GET' && /\/check-runs$/.test(url)) return send(200, {total_count: 0, check_runs: []})
      if (req.method === 'GET' && /\/comments$/.test(url)) return send(200, [])
      if (req.method === 'POST' && /\/comments$/.test(url)) return send(201, {id: nextId++})
      if (req.method === 'PATCH' && /\/comments\/\d+$/.test(url)) return send(200, {id: Number(url.split('/').pop())})
      send(404, {message: 'not mocked'})
    })
  })
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        digest: () => hash.copy().digest('hex'),
        stats: log,
        close: () => new Promise(r => server.close(r))
      })
    })
  })
}
