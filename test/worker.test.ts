// The real worker wiring over Orca's mock host. Connections are faked: no network here.
// The "real main" test loads the built bundle (dist/worker.mjs), so it checks what actually ships.
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
// @ts-ignore -- the bundle has no type declarations; its shape is checked below.
import * as bundle from '../dist/worker.mjs'
import { createRuntime, destinationChanged, statusText } from '../src/worker/runtime.ts'

const main = bundle as { default: (orca: OrcaWorkerApi) => void }
import { VERSION, type ConnectionProfile } from '../src/shared/protocol.ts'
import { GOOD } from './fixtures.ts'

const PASSWORD = 'correct horse battery staple'

async function mount(keyring = 'os-keyring') {
  const tested: { profile: ConnectionProfile; password: string }[] = []
  const host = mockHost({ results: { 'secrets.protection': { status: keyring } } })
  const worker = await mountWorker(
    {
      default: (orca: OrcaWorkerApi) =>
        createRuntime(orca, {
          // Never the real Azure CLI in unit tests.
          cliToken: async () => ({ token: 'fake-entra-token', expiresAt: Date.now() + 3600_000 }),
          testConnection: async (profile, password) => {
            tested.push({ profile, password })
            return { serverVersion: 'PostgreSQL 18', user: profile.user, database: profile.database, tls: { version: 'TLSv1.3', cipher: 'x' }, ms: 1 }
          }
        })
    },
    { host }
  )
  return { worker, host, tested }
}

const secretsOf = (host: { data(): { secrets: Record<string, unknown> } }) => host.data().secrets

test('the built bundle starts, answers pg.state and sets the status bar', async () => {
  const host = mockHost({ results: { 'secrets.protection': { status: 'os-keyring' } } })
  const worker = await mountWorker(main, { host })
  assert.deepEqual(await worker.request('pg.state'), { version: VERSION, connected: 0, browser: 0, tabs: 0, keyring: 'os-keyring' })
  assert.equal((host.callsOf('statusBar.update') as { text?: string }[]).at(-1)?.text, 'PG: 0 open')
  await worker.deactivate()
})

test('save with a remembered password: keyring only, never in the profile or the list', async () => {
  const { worker, host } = await mount()
  const saved = await worker.request('pg.profiles.save', { profile: GOOD as never, password: PASSWORD })
  assert.ok(saved.ok)
  if (!saved.ok) return
  assert.equal(saved.data.hasPassword, true)
  assert.equal(secretsOf(host)[`pw:${saved.data.id}`], PASSWORD)
  const list = await worker.request('pg.profiles.list')
  assert.ok(!JSON.stringify(list).includes(PASSWORD))
  assert.ok(!JSON.stringify(host.data().storage).includes(PASSWORD))
  assert.deepEqual(worker.posts.at(-1), { event: 'pg.changed', payload: { reason: 'profiles' } })
  await worker.deactivate()
})

test('remember off: the password is not stored', async () => {
  const { worker, host } = await mount()
  const saved = await worker.request('pg.profiles.save', {
    profile: { ...GOOD, auth: { kind: 'password', remember: false } } as never,
    password: PASSWORD
  })
  assert.ok(saved.ok)
  assert.deepEqual(secretsOf(host), {})
  await worker.deactivate()
})

test('no OS keyring: refusing to remember leaves nothing half-saved', async () => {
  const { worker, host } = await mount('unavailable')
  const saved = await worker.request('pg.profiles.save', { profile: GOOD as never, password: PASSWORD })
  assert.equal(saved.ok, false)
  if (!saved.ok) assert.equal(saved.error.code, 'keyring_unavailable')
  assert.deepEqual(await worker.request('pg.profiles.list'), [])
  assert.deepEqual(secretsOf(host), {})
  await worker.deactivate()
})

test('test uses the remembered password, or asks for one', async () => {
  const { worker, tested } = await mount()
  const saved = await worker.request('pg.profiles.save', { profile: GOOD as never, password: PASSWORD })
  assert.ok(saved.ok)
  if (!saved.ok) return
  assert.ok((await worker.request('pg.profiles.test', { id: saved.data.id })).ok)
  assert.equal(tested.at(-1)?.password, PASSWORD)

  const ask = await worker.request('pg.profiles.save', {
    profile: { ...GOOD, name: 'ask', auth: { kind: 'password', remember: false } } as never
  })
  assert.ok(ask.ok)
  if (!ask.ok) return
  const missing = await worker.request('pg.profiles.test', { id: ask.data.id })
  assert.equal(missing.ok, false)
  if (!missing.ok) assert.equal(missing.error.code, 'password_required')
  assert.ok((await worker.request('pg.profiles.test', { id: ask.data.id, password: 'typed' })).ok)
  assert.equal(tested.at(-1)?.password, 'typed')
  await worker.deactivate()
})

test('a saved password is never sent to a different server or user', async () => {
  const { worker, host, tested } = await mount()
  const saved = await worker.request('pg.profiles.save', { profile: GOOD as never, password: PASSWORD })
  assert.ok(saved.ok)
  if (!saved.ok) return
  const before = tested.length

  const testMoved = await worker.request('pg.profiles.test', { draft: { ...GOOD, id: saved.data.id, host: 'attacker.example.com' } as never })
  assert.equal(testMoved.ok, false)
  if (!testMoved.ok) assert.equal(testMoved.error.code, 'password_required')
  assert.equal(tested.length, before, 'no connection attempt was made')

  const sameServer = await worker.request('pg.profiles.test', { draft: { ...GOOD, id: saved.data.id, color: 'red' } as never })
  assert.ok(sameServer.ok, 'unchanged destination may reuse it')

  const moved = await worker.request('pg.profiles.save', { profile: { ...GOOD, id: saved.data.id, user: 'other' } as never })
  assert.ok(moved.ok)
  if (moved.ok) assert.equal(moved.data.hasPassword, false)
  assert.deepEqual(secretsOf(host), {}, 'saving a new destination drops the old password')
  await worker.deactivate()
})

test('delete removes the profile and its password', async () => {
  const { worker, host } = await mount()
  const saved = await worker.request('pg.profiles.save', { profile: GOOD as never, password: PASSWORD })
  assert.ok(saved.ok)
  if (!saved.ok) return
  assert.deepEqual(await worker.request('pg.profiles.delete', { id: saved.data.id }), { ok: true, data: null })
  assert.deepEqual(secretsOf(host), {})
  assert.deepEqual(await worker.request('pg.profiles.list'), [])
  await worker.deactivate()
})

test('invalid input returns a typed error naming the field', async () => {
  const { worker } = await mount()
  const bad = await worker.request('pg.profiles.save', { profile: { ...GOOD, host: 'x/y' } as never })
  assert.equal(bad.ok, false)
  if (!bad.ok) assert.deepEqual([bad.error.code, bad.error.field], ['invalid_profile', 'host'])
  await worker.deactivate()
})

test('Entra (Azure CLI) profiles connect with the token as the password, and store no password', async () => {
  const { worker, host, tested } = await mount()
  const entraProfile = { ...GOOD, auth: { kind: 'entra', source: 'azure-cli', scope: 'azure-flexible' } }
  const saved = await worker.request('pg.profiles.save', { profile: entraProfile as never, password: 'ignored' })
  assert.ok(saved.ok)
  if (!saved.ok) return
  assert.equal(saved.data.hasPassword, false)
  assert.deepEqual(secretsOf(host), {}, 'no password stored for Entra profiles')
  assert.ok((await worker.request('pg.profiles.test', { id: saved.data.id })).ok)
  assert.equal(tested.at(-1)?.password, 'fake-entra-token')
  await worker.deactivate()
})

test('browser sign-in without a client id explains what is missing', async () => {
  const { worker } = await mount()
  const saved = await worker.request('pg.profiles.save', {
    profile: { ...GOOD, auth: { kind: 'entra', source: 'browser', scope: 'azure-flexible' } } as never
  })
  assert.ok(saved.ok)
  if (!saved.ok) return
  const signIn = await worker.request('pg.auth.signIn', { id: saved.data.id })
  assert.equal(signIn.ok, false)
  if (!signIn.ok) assert.equal(signIn.error.code, 'entra_not_configured')
  assert.deepEqual(await worker.request('pg.auth.info'), { browserConfigured: false, tenant: 'organizations' })
  await worker.deactivate()
})

test('production: dangerous statements are refused unconfirmed, before any connection opens', async () => {
  let driverCalls = 0
  const host = mockHost({ results: { 'secrets.protection': { status: 'os-keyring' } } })
  const worker = await mountWorker(
    {
      default: (orca: OrcaWorkerApi) =>
        createRuntime(orca, {
          driver: (() => {
            driverCalls++
            throw new Error('the database must not be touched')
          }) as never
        })
    },
    { host }
  )
  const saved = await worker.request('pg.profiles.save', { profile: { ...GOOD, production: true } as never, password: PASSWORD })
  assert.ok(saved.ok)
  if (!saved.ok) return
  const tabId = '00000000-0000-4000-8000-0000000000aa'
  const profileId = saved.data.id
  for (const script of ['delete from orders', 'select 1; drop table users', 'update t set x = 1', 'truncate t']) {
    const result: { ok: boolean; error?: { code: string } } = await worker.request('pg.query.run', {
      tabId,
      profileId,
      sql: script,
      baseOffset: 0,
      autocommit: false
    })
    assert.equal(result.ok, false, script)
    assert.equal(result.error?.code, 'confirm_required', script)
  }
  assert.equal(driverCalls, 0, 'no connection was opened')
  assert.equal((await worker.request('pg.state')).connected, 0)
  await worker.deactivate()
})

test('review #1: a read-only profile refuses statements that would turn read-only off, before connecting', async () => {
  let driverCalls = 0
  const host = mockHost({ results: { 'secrets.protection': { status: 'os-keyring' } } })
  const worker = await mountWorker(
    {
      default: (orca: OrcaWorkerApi) =>
        createRuntime(orca, {
          driver: (() => {
            driverCalls++
            throw new Error('the database must not be touched')
          }) as never
        })
    },
    { host }
  )
  const saved = await worker.request('pg.profiles.save', { profile: { ...GOOD, readOnly: true } as never, password: PASSWORD })
  assert.ok(saved.ok)
  if (!saved.ok) return
  const result: { ok: boolean; error?: { code: string } } = await worker.request('pg.query.run', {
    tabId: '00000000-0000-4000-8000-0000000000bb',
    profileId: saved.data.id,
    sql: 'begin read write; delete from orders; commit',
    baseOffset: 0,
    autocommit: true
  })
  assert.equal(result.error?.code, 'read_only_violation')
  assert.equal(driverCalls, 0)
  await worker.deactivate()
})

test('destinationChanged', () => {
  const a = { host: 'Db.example.com', port: 5432, user: 'u' }
  assert.equal(destinationChanged(a, { ...a, host: 'db.example.com' }), false)
  assert.equal(destinationChanged(a, { ...a, port: 5433 }), true)
  assert.equal(destinationChanged(a, { ...a, user: 'U' }), true)
})

test('status text', () => {
  assert.equal(statusText(2), 'PG: 2 open')
})

/** A worker whose focused workspace is `root` on `hostId`, with a saved profile. */
async function mountWithWorkspace(root: string, hostId: string | null = 'local', capabilities?: string[]) {
  const host = mockHost({
    ...(capabilities ? { capabilities } : {}),
    results: {
      'secrets.protection': { status: 'os-keyring' },
      'workspace.readContext': { workspaceId: 'ws-1', branch: 'main', displayName: 'ws', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'ws-1', kind: 'folder', name: 'ws', path: root, branch: null, hostId }], truncated: false },
      'editor.open': { opened: true }
    }
  })
  const worker = await mountWorker({ default: (orca: OrcaWorkerApi) => createRuntime(orca, {}) }, { host })
  const saved = await worker.request('pg.profiles.save', { profile: GOOD as never, password: PASSWORD })
  if (!saved.ok) throw new Error('save failed')
  return { worker, host, id: saved.data.id }
}

const TABLE = { kind: 'relation', db: 'shop', schema: 'public', name: 'orders', relkind: 'table' } as const

test('pg.editor.open: View Data writes a names-only query file in .pgstudio and opens it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pgstudio-'))
  try {
    const { worker, host, id } = await mountWithWorkspace(root)
    const result = await worker.request('pg.editor.open', { id, ref: TABLE, mode: 'data' })
    assert.deepEqual(result, { ok: true, data: { path: '.pgstudio/orders-1.pgsql' } })
    const text = readFileSync(join(root, '.pgstudio', 'orders-1.pgsql'), 'utf8')
    assert.equal(text, `-- connection: ${GOOD.name}
-- database: shop

SELECT * FROM public.orders
LIMIT 100;
`)
    assert.ok(!text.includes(GOOD.host) && !text.includes(GOOD.user) && !text.includes(PASSWORD))
    assert.deepEqual(host.callsOf('editor.open'), [{ workspaceId: 'ws-1', path: '.pgstudio/orders-1.pgsql' }])
    // The Query Tool starter runs as it is: the WHERE is a comment until the person fills it in.
    const tool = await worker.request('pg.editor.open', { id, ref: TABLE, mode: 'query' })
    assert.ok(tool.ok)
    assert.match(readFileSync(join(root, '.pgstudio', 'orders-2.pgsql'), 'utf8'), /\nSELECT \* FROM public\.orders\n-- WHERE <condition>\nLIMIT 100;\n$/)
    const query = await worker.request('pg.editor.open', { id, ref: { kind: 'server' }, mode: 'query' })
    assert.ok(query.ok)
    await worker.deactivate()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('pg.editor.open refuses remote workspaces, missing permissions and bad input without writing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pgstudio-'))
  try {
    const remote = await mountWithWorkspace(root, 'ssh:box')
    const r1: { ok: boolean; error?: { code: string } } = await remote.worker.request('pg.editor.open', { id: remote.id, ref: TABLE, mode: 'data' })
    assert.equal(r1.error?.code, 'workspace_unsupported')
    const r2: { ok: boolean; error?: { code: string } } = await remote.worker.request('pg.editor.open', { id: remote.id, ref: { kind: 'server' }, mode: 'data' })
    assert.equal(r2.error?.code, 'invalid_profile')
    const r3: { ok: boolean; error?: { code: string } } = await remote.worker.request('pg.editor.open', { id: remote.id, ref: TABLE, mode: 'drop' as never })
    assert.equal(r3.error?.code, 'invalid_profile')
    await remote.worker.deactivate()

    const limited = await mountWithWorkspace(root, 'local', ['secrets:own', 'storage:own', 'settings:own'])
    const r4: { ok: boolean; error?: { code: string } } = await limited.worker.request('pg.editor.open', { id: limited.id, ref: TABLE, mode: 'data' })
    assert.equal(r4.error?.code, 'permission_needed')
    assert.equal(limited.host.callsOf('editor.open').length, 0)
    await limited.worker.deactivate()
    assert.deepEqual(readdirSync(root), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('every connection: DELETE/UPDATE without WHERE need confirming, unless the setting is off', async () => {
  let driverCalls = 0
  const mountWith = async (settings: Record<string, boolean>) => {
    const host = mockHost({ settings, results: { 'secrets.protection': { status: 'os-keyring' } } })
    return mountWorker(
      {
        default: (orca: OrcaWorkerApi) =>
          createRuntime(orca, {
            driver: (() => {
              driverCalls++
              throw new Error('stop here')
            }) as never
          })
      },
      { host }
    )
  }
  const run = async (worker: Awaited<ReturnType<typeof mountWith>>, sql: string) => {
    const saved = await worker.request('pg.profiles.save', { profile: { ...GOOD, name: `p${sql.length}` } as never, password: PASSWORD })
    if (!saved.ok) throw new Error('save failed')
    const result: { ok: boolean; error?: { code: string; detail?: string } } = await worker.request('pg.query.run', {
      tabId: '00000000-0000-4000-8000-0000000000cc',
      profileId: saved.data.id,
      sql,
      baseOffset: 0,
      autocommit: true
    })
    return result
  }
  const on = await mountWith({})
  const refused = await run(on, 'delete from orders')
  assert.equal(refused.error?.code, 'confirm_required')
  assert.match(refused.error?.detail ?? '', /DELETE without WHERE/)
  assert.equal(driverCalls, 0, 'refused before connecting')
  await on.deactivate()

  const off = await mountWith({ confirmDestructive: false })
  const passed = await run(off, 'update t set x = 1')
  assert.notEqual(passed.error?.code, 'confirm_required')
  assert.equal(driverCalls, 1, 'with the setting off it goes on to connect')
  await off.deactivate()
})

test('WSL Query Tool and View Data create files and open them on the selected WSL worktree', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pgstudio-wsl-'))
  const opened: string[] = []
  const remote = { id: 'wsl:test', name: 'feature', branch: 'refs/heads/feature', root, environment: 'wsl:ubuntu', worktree: 'worktree' }
  const host = mockHost({ results: {
    'secrets.protection': { status: 'os-keyring' },
    'workspace.readContext': { workspaceId: 'remote-id', displayName: 'feature', branch: 'feature', terminals: [] },
    'workspace.list': { workspaces: [], truncated: false }
  } })
  const worker = await mountWorker({ default: (orca: OrcaWorkerApi) => createRuntime(orca, { wslHosts: {
    list: async () => [remote], open: async (selected, path) => { assert.equal(selected, remote); opened.push(path) }
  } }) }, { host })
  try {
    const saved = await worker.request('pg.profiles.save', { profile: GOOD as never, password: PASSWORD })
    assert.ok(saved.ok)
    if (!saved.ok) return
    for (const mode of ['query', 'data'] as const) assert.ok((await worker.request('pg.editor.open', { id: saved.data.id, ref: TABLE, mode })).ok)
    assert.deepEqual(opened, ['.pgstudio/orders-1.pgsql', '.pgstudio/orders-2.pgsql'])
    assert.match(readFileSync(join(root, opened[1]!), 'utf8'), /SELECT \* FROM public\.orders/)
    assert.deepEqual(host.callsOf('editor.open'), [])
  } finally { await worker.deactivate(); rmSync(root, { recursive: true, force: true }) }
})

test('imported connection uses ordinary secure save and never overwrites a duplicate', async () => {
  const { parseImport } = await import('../src/panel/views/import.ts')
  const raw = JSON.stringify({ version: 1, connections: [{ name: 'Imported', host: 'localhost', port: 5432, database: 'example', user: 'example', password: PASSWORD }] })
  const { worker, host } = await mount()
  try {
    const entry = parseImport(raw, true)[0]!
    const saved = await worker.request('pg.profiles.save', { profile: entry.profile, password: entry.password! })
    assert.ok(saved.ok)
    if (!saved.ok) return
    assert.equal(secretsOf(host)[`pw:${saved.data.id}`], PASSWORD)
    assert.ok(!JSON.stringify(host.data().storage).includes(PASSWORD))
    const duplicate = await worker.request('pg.profiles.save', { profile: { ...entry.profile, name: 'IMPORTED' }, password: entry.password! })
    assert.ok(!duplicate.ok)
    if (!duplicate.ok) assert.equal(duplicate.error.code, 'duplicate_name')
    assert.equal((await worker.request('pg.profiles.list')).length, 1)
  } finally { await worker.deactivate() }
  const limited = await mount('unavailable')
  try {
    const entry = parseImport(raw, false)[0]!
    const saved = await limited.worker.request('pg.profiles.save', { profile: entry.profile })
    assert.ok(saved.ok)
    assert.ok(!JSON.stringify(limited.host.data().storage).includes(PASSWORD))
    assert.ok(!JSON.stringify(secretsOf(limited.host)).includes(PASSWORD))
  } finally { await limited.worker.deactivate() }
})
