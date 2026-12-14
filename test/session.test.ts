import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { createRuntime } from '../src/worker/runtime.ts'
import { ExecutionHistory } from '../src/worker/history.ts'
import { GOOD } from './fixtures.ts'

const HASH = 'a'.repeat(64)
const TAB = '00000000-0000-4000-8000-000000000088'
const pause = () => new Promise((resolve) => setTimeout(resolve, 10))

test('worker retains a long multi-insert run while the frame is replaced and never reruns it on history reads', async () => {
  let release!: () => void
  const blocked = new Promise<void>((resolve) => { release = resolve })
  const calls: string[] = []
  const driver = (() => ({
    unsafe(sql: string) {
      const query = {
        cancel() {},
        raw() {
          return Object.assign((async () => {
            calls.push(sql)
            if (calls.length === 1) await blocked
            return Object.assign([], { command: 'INSERT', count: 1, columns: [] })
          })(), { cancel() {} })
        }
      }
      return query
    },
    async end() {}
  })) as never
  const host = mockHost({ results: { 'secrets.protection': { status: 'os-keyring' } } })
  const worker = await mountWorker({ default: (orca: OrcaWorkerApi) => createRuntime(orca, { driver }) }, { host })
  try {
    const saved = await worker.request('pg.profiles.save', { profile: GOOD as never, password: 'test-password' })
    assert.ok(saved.ok)
    if (!saved.ok) return
    const started = await worker.request('pg.query.run', { tabId: TAB, profileId: saved.data.id, documentHash: HASH, baseOffset: 0, sql: 'insert into t values (1); insert into t values (2);', autocommit: false })
    assert.ok(started.ok)
    if (!started.ok) return
    let history = await worker.request('pg.query.history')
    assert.equal(history[0]?.status, 'running')
    assert.equal(history[0]?.hash, HASH)
    assert.equal(history[0]?.tx, 'active')
    assert.equal(calls.length, 1)
    // The new frame only asks for snapshots; it never invokes run again.
    history = await worker.request('pg.query.history')
    assert.equal(history[0]?.runId, started.data.runId)
    assert.equal(calls.length, 1)
    release()
    for (let i = 0; i < 100; i++) { history = await worker.request('pg.query.history'); if (history[0]?.status === 'finished') break; await pause() }
    assert.equal(history[0]?.status, 'finished')
    assert.equal(history[0]?.tx, 'active')
    assert.equal(calls.length, 2)
    assert.deepEqual(history[0]?.commands, [{ command: 'INSERT', count: 1 }, { command: 'INSERT', count: 1 }])
    assert.equal(history[0]?.events.filter((event) => event.kind === 'statement').length, 2)
    assert.ok(!JSON.stringify(host.data().storage).includes('test-password'))
    assert.ok(!JSON.stringify(host.data().storage).includes('insert into'))
  } finally { release(); await worker.deactivate() }
})

test('persistent running history is outcome unknown after worker restart, with no rows or SQL', async () => {
  const values = new Map<string, unknown>()
  const port = { get: async (key: string) => values.get(key), set: async (key: string, value: unknown) => { values.set(key, structuredClone(value)) } }
  const old = new ExecutionHistory(port)
  await old.begin({ tabId: TAB, runId: 'run-id', hash: HASH, profileId: 'profile', connection: 'test', database: 'demo', started: 1, autocommit: true, tx: 'idle' }, 'insert secret sql')
  const next = new ExecutionHistory(port)
  const [item] = await next.list()
  assert.equal(item?.status, 'unknown')
  assert.equal(item?.available, false)
  assert.equal(item?.snippet, '')
  assert.ok(!JSON.stringify([...values]).includes('insert secret sql'))
})

test('a failed initial history write does not leave a phantom running execution', async () => {
  const history = new ExecutionHistory({ get: async () => null, set: async () => { throw Error('unavailable') } })
  await assert.rejects(history.begin({ tabId: TAB, runId: 'run-id', hash: HASH, profileId: 'profile', connection: 'test', database: 'demo', started: 1, autocommit: true, tx: 'idle' }, 'select 1'))
  assert.deepEqual(await history.list(), [])
})
