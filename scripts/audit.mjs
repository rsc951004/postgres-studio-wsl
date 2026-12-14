#!/usr/bin/env node
// Static security audit, no dependencies, no network. Runs locally (npm run check) and in CI.
//
// Private denylist: put identifiers that must never be committed (your server names, users,
// database names, tenant IDs, emails...) one per line in `.audit-private.txt`. That file is
// git-ignored, so the list itself is never published. Every file that could be committed is
// checked against it. CI has no such file and skips that check; run it locally before pushing.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const findings = []
const fail = (file, message) => findings.push(`${file}: ${message}`)
const rel = (path) => relative(root, path).split(sep).join('/')

const SKIP_DIRS = new Set(['node_modules', '.orca', '.git', '.build-verify', '.pgstudio'])
const SKIP_FILES = new Set(['.audit-private.txt', 'test/live.local.json'])

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return SKIP_DIRS.has(name) ? [] : walk(path)
    return SKIP_FILES.has(rel(path)) ? [] : [path]
  })
}

const all = walk(root)
const textFiles = all.filter((p) => !/\.(png|jpg|jpeg|webp|gif|ico)$/i.test(p))
const src = all.filter((p) => rel(p).startsWith('src/') && p.endsWith('.ts'))
const frames = src.filter((p) => /^src\/(panel|editor)\//.test(rel(p)))

// 1. Source rules
const RULES = [
  { pattern: /\beval\s*\(|new\s+Function\s*\(/, message: 'eval / new Function is not allowed' },
  { pattern: /\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML\s*\(|document\.write\s*\(/, message: 'HTML injection sinks are not allowed; use textContent' },
  { pattern: /\bconsole\.(log|error|warn|info|debug)\s*\(/, message: 'console output is not allowed in src (use orca.log)' },
  { pattern: /TEMP-DEBUG/, message: 'leftover temporary debug code' },
  { pattern: /ssl\s*:\s*['"](require|prefer|allow)['"]/, message: "TLS modes require/prefer/allow skip certificate checks; use 'verify-full'" }
]
for (const path of src) {
  const text = readFileSync(path, 'utf8')
  for (const rule of RULES) if (rule.pattern.test(text)) fail(rel(path), rule.message)
}

// 2. Frames (panel, editor) never touch Node, secrets or the network
for (const path of frames) {
  const text = readFileSync(path, 'utf8')
  if (/from\s+['"]node:|\brequire\s*\(/.test(text)) fail(rel(path), 'frames must not import Node built-ins')
  if (/orca\.secrets\b|\bsecrets\.(get|set|delete)\s*\(/.test(text)) fail(rel(path), 'frames must never touch secrets')
  if (/\bfetch\s*\(|XMLHttpRequest|WebSocket/.test(text)) fail(rel(path), 'frames must not make network requests')
}

// 3. Node modules the worker may use, and where
const NODE_ALLOWED = {
  'node:child_process': ['src/worker/auth/azcli.ts', 'src/worker/hosts.ts'],
  'node:http': ['src/worker/auth/msal.ts'],
  'node:fs': ['src/worker/files.ts', 'src/worker/hosts.ts'],
  'node:fs/promises': ['src/worker/files.ts']
}
for (const path of src) {
  const text = readFileSync(path, 'utf8')
  for (const [module, files] of Object.entries(NODE_ALLOWED)) {
    if (text.includes(`'${module}'`) && !files.includes(rel(path))) fail(rel(path), `${module} may only be used in ${files.join(', ')}`)
  }
}

// 4. Bundles: no eval in anything Orca runs
for (const name of ['worker.mjs', 'panel.js', 'editor.js']) {
  const path = join(root, 'dist', name)
  if (!existsSync(path)) {
    fail(`dist/${name}`, 'missing; run npm run build')
    continue
  }
  if (/\beval\s*\(|new\s+Function\s*\(/.test(readFileSync(path, 'utf8'))) fail(`dist/${name}`, 'bundle contains eval / new Function')
}

// 5. Manifest: exactly the capabilities we explain in SECURITY.md
const manifest = JSON.parse(readFileSync(join(root, 'orca-plugin.json'), 'utf8'))
const capabilities = (manifest.capabilities ?? []).map((c) => c.kind).sort()
const expected = ['secrets:own', 'settings:own', 'storage:own', 'workspace:read', 'workspace:write']
if (JSON.stringify(capabilities) !== JSON.stringify(expected)) {
  fail('orca-plugin.json', `capabilities must be exactly ${expected.join(', ')}; got ${capabilities.join(', ')}`)
}
if (manifest.execution !== 'trusted-worker') fail('orca-plugin.json', 'unexpected execution profile')
if (manifest.contributes?.mcpServers?.length) fail('orca-plugin.json', 'MCP servers are planned for a later phase, not v0.1')

// 6. Private denylist (local only)
const privateList = join(root, '.audit-private.txt')
let privateChecked = 0
if (existsSync(privateList)) {
  const terms = readFileSync(privateList, 'utf8')
    .split(/\r?\n/)
    .map((t) => t.trim())
    .filter((t) => t && !t.startsWith('#'))
  for (const path of textFiles) {
    const text = readFileSync(path, 'utf8').toLowerCase()
    for (const term of terms) {
      if (text.includes(term.toLowerCase())) fail(rel(path), 'contains a private identifier from .audit-private.txt')
    }
  }
  privateChecked = terms.length
}

if (findings.length) {
  console.error(`Security audit: ${findings.length} finding(s)`)
  for (const finding of [...new Set(findings)]) console.error(`  - ${finding}`)
  process.exit(1)
}
console.log(
  `Security audit: ok (${src.length} source files, ${textFiles.length} files; ` +
    (privateChecked ? `${privateChecked} private identifiers checked)` : 'private denylist not present — skipped)')
)
