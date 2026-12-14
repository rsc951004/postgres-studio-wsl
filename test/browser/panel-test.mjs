// Runs the built panel in Chromium against an in-memory Orca host; no database or installed plugin.
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve, extname } from 'node:path'
import { spawn } from 'node:child_process'
import assert from 'node:assert/strict'
const root = fileURLToPath(new URL('../..', import.meta.url))
const allowed = new Set(['/test/browser/panel.html', '/test/browser/reload.html', '/ui/panel.css', '/dist/panel.js'])
const server = createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname
  if (!allowed.has(pathname)) { res.writeHead(404).end(); return }
  try { const data = await readFile(resolve(root, '.' + pathname)); res.setHeader('content-type', ({ '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript' })[extname(pathname)]); res.end(data) } catch { res.writeHead(500).end() }
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
try {
  async function check(page, expected) {
    const url = `http://127.0.0.1:${server.address().port}/test/browser/${page}`
    const child = spawn('/usr/local/bin/chromium-headless', ['--no-sandbox', '--disable-gpu', '--dump-dom', '--virtual-time-budget=3000', url])
    let output = '', errors = ''
    child.stdout.on('data', data => { output += data })
    child.stderr.on('data', data => { errors += data })
    const code = await new Promise(resolve => child.on('close', resolve))
    assert.equal(code, 0, errors)
    const result = output.match(/<pre id="result">([^<]+)<\/pre>/)?.[1]
    assert.ok(result, `No result: ${output}`)
    assert.deepEqual(JSON.parse(result.replaceAll('&quot;', '"')), expected)
  }
  await check('panel.html', { retained: true, entraHidden: true, switched: true, passwordNeverStored: true, restored: true, cleared: true })
  await check('reload.html', { restored: true, passwordBlank: true, passwordNeverStored: true, cleared: true })
  process.stdout.write('Panel focus, draft and frame recreation: ok\n')
} finally { server.close() }
