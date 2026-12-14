import { assert, test } from 'orca/testing'
import { parseImport } from '../src/panel/views/import.ts'

const payload = JSON.stringify({ version: 1, connections: [ { name: 'Local', host: 'localhost', port: 5432, database: 'example', user: 'example', password: 'only-a-test', id: 'must-not-be-used' } ] })
test('import defaults are secure and only known fields survive', () => {
  const [entry] = parseImport(payload, true)
  assert.ok(entry)
  assert.equal(entry.password, 'only-a-test')
  assert.deepEqual(entry.profile.auth, { kind: 'password', remember: true })
  assert.deepEqual(entry.profile.tls, { mode: 'verify-full' })
  assert.equal(entry.profile.id, undefined)
  assert.ok(!JSON.stringify(entry.profile).includes('only-a-test'))
  assert.equal(parseImport(payload, false)[0]!.profile.auth.kind, 'password')
  assert.deepEqual(parseImport(payload, false)[0]!.profile.auth, { kind: 'password', remember: false })
})
test('import rejects bad envelopes and flags unsafe passwords without echoing them', () => {
  assert.throws(() => parseImport('{', true))
  assert.throws(() => parseImport('{"version":2,"connections":[]}', true))
  const [entry] = parseImport(JSON.stringify({version:1, connections:[{password: 'bad\u0000secret'}]}), true)
  assert.ok(entry?.invalid)
  assert.ok(!entry.invalid.includes('bad'))
})
