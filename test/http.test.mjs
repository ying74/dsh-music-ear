/**
 * Route-level check: a real HTTP server, the real handlers.
 *
 * Run with: node test/http.test.mjs
 */
import assert from 'node:assert/strict'
import http from 'node:http'

const { apply } = await import('../index.js')

const routes = []
const disposers = []
const fakeCtx = {
  effect(callback) {
    const dispose = callback()
    disposers.push(dispose)
    return dispose
  },
  inject(_dependencies, callback) {
    return callback(fakeCtx)
  },
  tools: { register: () => () => undefined },
  webServer: {
    register(route) {
      routes.push(route)
      return () => undefined
    },
  },
}
apply(fakeCtx, {})

const server = http.createServer((request, response) => {
  const { pathname } = new URL(request.url, 'http://127.0.0.1')
  const route = routes.find((entry) => entry.path === pathname)
  if (route === undefined) {
    response.statusCode = 404
    response.end()
    return
  }
  route.handler(request, response)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`

// --- status route answers JSON even when no player is running -----------
{
  const response = await fetch(`${base}/api/dsh-music-ear/now`)
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.ok(body.now !== undefined)
  assert.equal(typeof body.now.available, 'boolean')
  assert.equal(body.ear.recording, false)
  assert.deepEqual(body.ear.caps, {})
}

// --- ingest then read ---------------------------------------------------
{
  const frames = Array.from({ length: 8 }, (_value, index) => ({
    t: Date.now() - (8 - index) * 240,
    rms: -30,
    centroid: 1500,
    flux: 0.2,
    low: 0.3,
    mid: 0.4,
    high: 0.3,
    chroma: new Array(12).fill(1),
    spec: new Array(12).fill(0.5),
  }))
  const posted = await fetch(`${base}/api/dsh-music-ear/ingest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ state: { recording: true, source: 'system', caps: { systemAudio: true } }, frames }),
  })
  assert.equal(posted.status, 204)
  const body = await (await fetch(`${base}/api/dsh-music-ear/now`)).json()
  assert.equal(body.ear.recording, true)
  assert.equal(body.ear.source, 'system')
  assert.equal(body.ear.frames, 8)
  assert.equal(body.ear.caps.systemAudio, true)
}

// --- method and body validation -----------------------------------------
{
  const wrongMethod = await fetch(`${base}/api/dsh-music-ear/ingest`)
  assert.equal(wrongMethod.status, 405)
  assert.equal(wrongMethod.headers.get('allow'), 'POST')

  const badJson = await fetch(`${base}/api/dsh-music-ear/ingest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{not json',
  })
  assert.equal(badJson.status, 400)

  const wrongNow = await fetch(`${base}/api/dsh-music-ear/now`, { method: 'POST' })
  assert.equal(wrongNow.status, 405)
}

server.close()
// Release the persistent PowerShell media helper, otherwise Node stays alive.
for (const dispose of disposers) if (typeof dispose === 'function') dispose()
console.log('http.test.mjs ok')
