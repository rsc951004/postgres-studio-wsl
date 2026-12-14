// Wires the worker together. main.ts calls createRuntime with Orca's real API; tests pass fakes.
import type { OrcaWorkerApi } from 'orca/worker'
import { StudioError, toPublicError } from '../shared/errors.ts'
import {
  VERSION,
  type ConnectionProfile,
  type ConnectionTest,
  type ProfileView,
  type Result,
  type StudioState
} from '../shared/protocol.ts'
import type { CliTokenFn } from './auth/entra.ts'
import { TokenService } from './auth/entra.ts'
import { BrowserAuth, type MsalFactory } from './auth/msal.ts'
import { children, completionSchema, countRows, databaseOf, validateRef } from './db/catalog.ts'
import { mapError, testConnection, type Driver } from './db/connect.ts'
import { Pools } from './db/pools.ts'
import { LiveConnections } from './db/live.ts'
import { MemoryBudget, QuerySession } from './db/runner.ts'
import { KeyStore, type SecretsPort } from './keystore.ts'
import { ProfileStore, validateDraft } from './profiles.ts'
import { splitStatements } from '../shared/splitter.ts'
import { needsConfirm, readOnlyBypass } from '../shared/danger.ts'
import { qualified, selectTop } from '../shared/sql.ts'
import { createQueryFile, queryFileText } from './files.ts'
import { createHash, randomUUID } from 'node:crypto'
import { ExecutionHistory } from './history.ts'
import { createWslHosts, focusedCandidate, type WslHosts, type WslWorkspace } from './hosts.ts'

export type RuntimeDeps = {
  wslHosts?: WslHosts
  /** postgres.js; main.ts passes the real one, tests pass nothing or a fake. */
  driver?: Driver
  /** MSAL's PublicClientApplication factory; main.ts passes the real one. */
  msal?: MsalFactory
  /** Replaces the Azure CLI token call (unit tests). */
  cliToken?: CliTokenFn
  /** Replaces the connection test entirely (unit tests). */
  testConnection?: (profile: ConnectionProfile, password: string) => Promise<ConnectionTest>
}

export function statusText(connected: number): string {
  return `PG: ${connected} open`
}

/** True when an edit would send credentials to a different server or as a different user. */
export function destinationChanged(
  before: Pick<ConnectionProfile, 'host' | 'port' | 'user'>,
  after: Pick<ConnectionProfile, 'host' | 'port' | 'user'>
): boolean {
  return (
    before.host.toLowerCase() !== after.host.toLowerCase() || before.port !== after.port || before.user !== after.user
  )
}

async function settle<T>(task: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, data: await task() }
  } catch (error) {
    return { ok: false, error: toPublicError(error) }
  }
}

function secretsPort(orca: OrcaWorkerApi): SecretsPort {
  const granted = (): boolean => orca.grantedCapabilities.includes('secrets:own')
  return {
    async protection() {
      if (!granted()) return 'unavailable'
      try {
        return (await orca.host.call('secrets.protection')).status
      } catch {
        return 'unknown'
      }
    },
    get: async (key) => (granted() ? orca.secrets.get(key) : null),
    set: async (key, value) => {
      if (!granted()) throw new StudioError('keyring_unavailable')
      await orca.secrets.set(key, value)
    },
    delete: async (key) => {
      if (granted()) await orca.secrets.delete(key)
    }
  }
}

export type Runtime = { close(): Promise<void> }

export function createRuntime(orca: OrcaWorkerApi, deps: RuntimeDeps = {}): Runtime {
  const runTest =
    deps.testConnection ??
    ((profile: ConnectionProfile, password: string): Promise<ConnectionTest> => {
      if (!deps.driver) throw new StudioError('internal')
      return testConnection(deps.driver, profile, password)
    })
  const secrets = secretsPort(orca)
  const keys = new KeyStore(secrets)
  const tokens = new TokenService({
    settings: async () =>
      orca.grantedCapabilities.includes('settings:own') ? ((await orca.settings.get()) as Record<string, unknown>) : {},
    ...(deps.cliToken ? { cli: deps.cliToken } : {}),
    browser: deps.msal ? new BrowserAuth(deps.msal, secrets) : null
  })
  const profiles = new ProfileStore({
    get: (key) => orca.storage.get(key),
    set: (key, value) => orca.storage.set(key, value as never)
  })
  const history = new ExecutionHistory({ get: (key) => orca.storage.get(key), set: (key, value) => orca.storage.set(key, value as never) })
  const state = { connected: 0, browser: 0, tabs: 0 }
  /** Query Tool sessions, one per editor tab. */
  const sessions = new Map<string, QuerySession>()
  /** Connections really open now; the count only changes when one opens or closes. */
  const live = new LiveConnections(() => {
    const { browser, tabs, total } = live.counts()
    if (total === state.connected && browser === state.browser) return
    Object.assign(state, { connected: total, browser, tabs })
    void refreshStatusBar()
    changed('connections')
  })
  const countChanged = (): void => changed('connections')
  const pools = deps.driver ? new Pools(deps.driver, () => countChanged(), 8, live) : null
  /** Passwords typed for "ask each time" profiles, kept in memory for the open session only. */
  const sessionPasswords = new Map<string, string>()
  const closeSession = async (tabId: string): Promise<void> => {
    const session = sessions.get(tabId)
    if (!session) return
    sessions.delete(tabId)
    history.release(tabId)
    await session.close()
    live.forget(`tab:${tabId}`)
    countChanged()
  }
  const closeProfile = async (id: string): Promise<void> => {
    sessionPasswords.delete(id)
    await pools?.closeProfile(id)
    for (const [tabId, session] of sessions) if (session.profileId === id) await closeSession(tabId)
  }

  const view = async (profile: ConnectionProfile): Promise<ProfileView> => ({
    ...profile,
    hasPassword: profile.auth.kind === 'password' && (await keys.hasPassword(profile.id))
  })
  const changed = (reason: string): void => orca.panels.post('pg.changed', { reason })

  const refreshStatusBar = async (): Promise<void> => {
    try {
      await orca.host.call('statusBar.update', {
        id: 'connections',
        text: statusText(state.connected),
        tone: state.connected > 0 ? 'success' : 'neutral',
        tooltip: `PostgreSQL Studio ${VERSION}: ${state.browser} browser, ${state.tabs} Query Tool`
      })
    } catch {
      // Desktop only.
    }
  }

  /**
   * The secret for one connection attempt: an Entra access token, or a password given now or
   * remembered in the keyring. Never returned to the panel.
   */
  const passwordFor = async (profile: ConnectionProfile, given: unknown): Promise<string> => {
    if (profile.auth.kind === 'entra') return tokens.token(profile)
    if (typeof given === 'string' && given !== '') return given
    const saved = profile.id ? await keys.password(profile.id) : null
    if (saved === null) throw new StudioError('password_required')
    return saved
  }

  /**
   * Bumped whenever a profile is saved or deleted. A connection's password function only works for
   * the generation it was created under, so an edit racing a connect can never send the new password
   * to the old host.
   */
  const generations = new Map<string, number>()
  const generation = (id: string): number => generations.get(id) ?? 0
  const bumpGeneration = (id: string): void => void generations.set(id, generation(id) + 1)
  /** Profiles being saved: nothing may connect for them until the save (keyring + profile) is done. */
  const saving = new Set<string>()
  /**
   * The password function for a profile, valid only for the generation captured when the request
   * started (`created`, taken before the profile was read) and never while that profile is saving.
   */
  const secretFor = (profile: ConnectionProfile, created: number): (() => Promise<string>) => {
    return async () => {
      if (saving.has(profile.id) || generation(profile.id) !== created) {
        throw new StudioError('not_found', { detail: 'The connection settings changed; try again.' })
      }
      return passwordFor(profile, sessionPasswords.get(profile.id))
    }
  }

  orca.panels.handle('pg.state', async (): Promise<StudioState> => ({
    version: VERSION,
    connected: state.connected,
    browser: state.browser,
    tabs: state.tabs,
    keyring: await keys.protection()
  }))

  orca.panels.handle('pg.profiles.list', async () => Promise.all((await profiles.list()).map(view)))

  orca.panels.handle('pg.profiles.save', (input) =>
    settle(async () => {
      const draft = validateDraft(input?.profile)
      const remember = draft.auth.kind === 'password' && draft.auth.remember
      const newPassword = input?.password
      // Check the keyring before writing anything, so a failed save leaves no half state.
      if (remember && typeof newPassword === 'string') {
        if ((await keys.protection()) !== 'os-keyring') throw new StudioError('keyring_unavailable')
      }
      // Pointing a profile at another server or user drops its remembered password, so it is never
      // sent somewhere it was not saved for.
      const before = draft.id ? await profiles.get(draft.id) : null
      const moved = before !== null && destinationChanged(before, draft)
      // While a profile and its keyring entry are being changed, nothing may connect with it: a
      // connection could otherwise pair the old host with the new password (or the reverse).
      if (draft.id) {
        saving.add(draft.id)
        bumpGeneration(draft.id)
      }
      try {
        const saved = await profiles.save(draft)
        if (!remember || newPassword === null || (moved && typeof newPassword !== 'string')) {
          await keys.forgetPassword(saved.id)
        } else if (typeof newPassword === 'string') await keys.savePassword(saved.id, newPassword)
        // Settings changed: open connections reconnect with the new ones next time.
        await closeProfile(saved.id)
        bumpGeneration(saved.id)
        changed('profiles')
        return view(saved)
      } finally {
        if (draft.id) saving.delete(draft.id)
      }
    })
  )

  orca.panels.handle('pg.profiles.delete', (input) =>
    settle(async () => {
      const id = typeof input?.id === 'string' ? input.id : ''
      saving.add(id)
      bumpGeneration(id)
      try {
        await profiles.delete(id)
        await keys.forgetPassword(id)
        await closeProfile(id)
        changed('profiles')
        return null
      } finally {
        saving.delete(id)
      }
    })
  )

  orca.panels.handle('pg.profiles.test', (input) =>
    settle(async () => {
      let profile: ConnectionProfile
      const given = input?.password
      if (typeof input?.id === 'string') profile = await profiles.get(input.id)
      else {
        const draft = validateDraft(input?.draft)
        profile = { ...draft, id: draft.id ?? '' }
        // A remembered password is only ever sent to the server it was saved for. If an edit
        // changes where it would go, the person has to type it again.
        if (draft.id && draft.auth.kind === 'password' && typeof given !== 'string') {
          const saved = await profiles.get(draft.id)
          if (destinationChanged(saved, draft)) {
            throw new StudioError('password_required', {
              detail: 'The server or user changed, so the saved password is not sent. Enter it to test.'
            })
          }
        }
      }
      const password = await passwordFor(profile, given)
      return runTest(profile, password)
    })
  )

  orca.panels.handle('pg.auth.info', async () => {
    const { clientId, tenant } = await tokens.entraSettings()
    return { browserConfigured: clientId !== null && deps.msal !== undefined, tenant }
  })

  orca.panels.handle('pg.auth.signIn', (input) =>
    settle(async () => {
      const profile = await profiles.get(typeof input?.id === 'string' ? input.id : '')
      const url = await tokens.startBrowserSignIn(profile, (outcome) => {
        orca.panels.post('pg.signin', outcome.message === undefined ? { profileId: outcome.profileId, ok: outcome.ok } : outcome)
        orca.log(`Microsoft sign-in ${outcome.ok ? 'completed' : 'failed'}`)
      })
      return { url }
    })
  )

  orca.panels.handle('pg.auth.signOut', () =>
    settle(async () => {
      await tokens.signOut()
      for (const p of await profiles.list()) {
        if (p.auth.kind === 'entra' && p.auth.source === 'browser') await closeProfile(p.id)
      }
      changed('signout')
      return null
    })
  )

  const openPool = async (profileId: unknown, database: string | null, given?: unknown) => {
    if (!pools) throw new StudioError('internal')
    const id = typeof profileId === 'string' ? profileId : ''
    const created = generation(id)
    const profile = await profiles.get(id)
    if (typeof given === 'string' && given !== '') sessionPasswords.set(profile.id, given)
    const secret = secretFor(profile, created)
    // Fail early (and without a network round trip) when a password is needed but missing.
    await secret()
    return { profile, sql: await pools.get(profile, database ?? profile.database, secret) }
  }

  orca.panels.handle('pg.browser.connect', (input) =>
    settle(async () => {
      try {
        const { sql } = await openPool(input?.id, null, input?.password)
        const [row] = await sql`select version() as v`
        return { serverVersion: String(row?.v ?? '').split(',')[0] ?? '' }
      } catch (error) {
        if (error instanceof StudioError && error.code === 'auth_failed' && typeof input?.id === 'string') {
          sessionPasswords.delete(input.id)
        }
        throw error
      }
    })
  )

  orca.panels.handle('pg.browser.disconnect', (input) =>
    settle(async () => {
      if (typeof input?.id === 'string') await closeProfile(input.id)
      return null
    })
  )

  orca.panels.handle('pg.browser.connected', () => pools?.profiles() ?? [])

  orca.panels.handle('pg.browser.children', (input) =>
    settle(async () => {
      const ref = validateRef(input?.ref)
      const { sql } = await openPool(input?.id, databaseOf(ref))
      try {
        return await children(sql, ref)
      } catch (error) {
        throw mapError(error)
      }
    })
  )

  orca.panels.handle('pg.browser.count', (input) =>
    settle(async () => {
      const ref = validateRef(input?.ref)
      const { sql } = await openPool(input?.id, databaseOf(ref))
      try {
        return { count: await countRows(sql, ref) }
      } catch (error) {
        throw error instanceof StudioError ? error : mapError(error)
      }
    })
  )

  orca.panels.handle('pg.editor.schema', (input) =>
    settle(async () => {
      const database = databaseName(input?.database)
      const { profile, sql } = await openPool(input?.id, database)
      try {
        return await completionSchema(sql, database ?? profile.database)
      } catch (error) {
        throw mapError(error)
      }
    })
  )

  const wslHosts = deps.wslHosts ?? createWslHosts()
  const focusedWorkspace = async (): Promise<{ id: string; root: string; remote?: WslWorkspace }> => {
    const granted = orca.grantedCapabilities
    if (!granted.includes('workspace:read') || !granted.includes('workspace:write')) throw new StudioError('permission_needed')
    const context = await orca.host.call('workspace.readContext')
    if (!context) throw new StudioError('no_workspace')
    const { workspaces } = await orca.host.call('workspace.list')
    // A known local workspace id is definitive; SSH workspaces retain upstream's refusal.
    const direct = workspaces.find((w) => w.id === context.workspaceId)
    if (direct) {
      if (direct.hostId !== null && direct.hostId !== 'local') throw new StudioError('workspace_unsupported')
      return { id: direct.id, root: direct.path }
    }
    let remote: WslWorkspace[]
    try { remote = await wslHosts.list() } catch { throw new StudioError('no_workspace') }
    const local = workspaces.filter((w) => w.hostId === null || w.hostId === 'local').map((w) => ({ name: w.name, branch: w.branch, id: w.id, root: w.path }))
    const selected = focusedCandidate([...local, ...remote], context)
    if (!selected) throw new StudioError('no_workspace')
    if ('environment' in selected) return { id: selected.id, root: selected.root, remote: selected as WslWorkspace }
    return { id: selected.id, root: selected.root }
  }

  orca.panels.handle('pg.editor.open', (input) =>
    settle(async () => {
      if (typeof input?.id !== 'string') throw new StudioError('not_found')
      const mode = input.mode === 'data' ? 'data' : input.mode === 'query' ? 'query' : null
      if (!mode) throw new StudioError('invalid_profile', { field: 'mode' })
      const ref = validateRef(input.ref)
      if (mode === 'data' && ref.kind !== 'relation') throw new StudioError('invalid_profile', { field: 'ref' })
      const profile = await profiles.get(input.id)
      const sql =
        ref.kind === 'relation'
          ? mode === 'data'
            ? selectTop(ref.schema, ref.name)
            : `SELECT * FROM ${qualified(ref.schema, ref.name)}\n-- WHERE <condition>\nLIMIT 100;\n`
          : ref.kind === 'server'
            ? 'select version();\n'
            : '\n'
      const stem = ref.kind === 'relation' ? ref.name : ref.kind === 'server' ? profile.name : ref.kind === 'database' ? ref.db : ref.schema
      const workspace = await focusedWorkspace()
      const path = await createQueryFile(workspace.root, stem, queryFileText(profile.name, databaseOf(ref), sql))
      if (workspace.remote) await wslHosts.open(workspace.remote, path)
      else await orca.host.call('editor.open', { workspaceId: workspace.id, path })
      return { path }
    })
  )

  /** An optional database name from the editor: a plain name, or null for the connection's own. */
  const databaseName = (value: unknown): string | null => {
    if (value === undefined || value === null || value === '') return null
    if (typeof value !== 'string' || value.length > 63 || /[\u0000-\u001f\u007f]/.test(value)) {
      throw new StudioError('invalid_profile', { field: 'database' })
    }
    return value
  }
  const MAX_SESSIONS = 20
  /** One memory budget for all Query Tool results: 256M characters across every tab. */
  const budget = new MemoryBudget(256 * 1024 * 1024)
  const TAB_ID = /^[A-Za-z0-9-]{8,64}$/
  const MAX_SCRIPT = 60 * 1024
  const tabIdOf = (value: unknown): string => {
    if (typeof value !== 'string' || !TAB_ID.test(value)) throw new StudioError('invalid_profile', { field: 'tabId' })
    return value
  }
  const sessionOf = (tabId: unknown): QuerySession => {
    const session = sessions.get(tabIdOf(tabId))
    if (!session) throw new StudioError('no_session')
    return session
  }
  const numberSetting = (settings: Record<string, unknown>, key: string, fallback: number, max: number): number => {
    const value = Number(settings[key])
    return Number.isInteger(value) && value >= 0 && value <= max ? value : fallback
  }
  const starting = new Set<string>()
  orca.panels.handle('pg.query.fingerprint', (input) => settle(async () => {
    if (typeof input?.text !== 'string' || input.text.length > 2_000_000) throw new StudioError('invalid_profile', { field: 'document', detail: 'Document is too large to identify.' })
    return createHash('sha256').update(input.text, 'utf8').digest('hex')
  }))
  orca.panels.handle('pg.query.history', () => history.list())

  orca.panels.handle('pg.query.run', (input) =>
    settle(async () => {
      if (!deps.driver) throw new StudioError('internal')
      const tabId = tabIdOf(input?.tabId)
      const script = typeof input?.sql === 'string' ? input.sql : ''
      const hash = input?.documentHash ?? randomUUID().replace(/-/g, '').repeat(2)
      if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new StudioError('invalid_profile', { field: 'documentHash' })
      if (script.length > MAX_SCRIPT) throw new StudioError('invalid_profile', { field: 'sql', detail: 'Scripts over 60 KB cannot be run from the editor yet.' })
      const statements = splitStatements(script).length
      if (statements > 500) throw new StudioError('invalid_profile', { field: 'sql', detail: 'At most 500 statements can run at once; split the script into smaller batches.' })
      const baseOffset = Number.isInteger(input?.baseOffset) && (input?.baseOffset ?? -1) >= 0 ? (input?.baseOffset as number) : 0
      if (starting.has(tabId)) throw new StudioError('busy')
      starting.add(tabId)
      try {
      const requestedId = typeof input?.profileId === 'string' ? input.profileId : ''
      const created = generation(requestedId) // before any await, so a racing save is always noticed
      const database = databaseName(input?.database)
      const stored = await profiles.get(requestedId)
      // Same server, user and credentials; only the database differs.
      const profile = database ? { ...stored, database } : stored
      const settings = orca.grantedCapabilities.includes('settings:own') ? ((await orca.settings.get()) as Record<string, unknown>) : {}
      const rowLimit = Math.max(1, numberSetting(settings, 'rowLimit', 1000, 1_000_000))
      const timeoutSec = profile.production
        ? numberSetting(settings, 'productionStatementTimeoutSec', 60, 86_400)
        : numberSetting(settings, 'statementTimeoutSec', 0, 86_400)

      // Read-only guard: the session starts read-only, but SQL could switch it back. Refuse that.
      if (profile.readOnly) {
        const bypass = readOnlyBypass(script)
        if (bypass) {
          throw new StudioError('read_only_violation', { detail: `statement ${bypass.statementIndex + 1}: ${bypass.snippet}` })
        }
      }

      // Safety rail, enforced here and not only in the editor: on production every dangerous statement,
      // elsewhere statements that wipe rows or objects, need an explicit confirmation, checked before
      // any connection is opened.
      if (input?.confirm !== true) {
        const found = needsConfirm(script, profile.production, settings.confirmDestructive !== false)
        if (found.length) {
          throw new StudioError('confirm_required', {
            detail: found.map((d) => `statement ${d.statementIndex + 1}: ${d.reason}`).join('; ')
          })
        }
      }

      // From here to sessions.set there is no await, so two first runs for one tab cannot both create a
      // session (and leak one).
      let session = sessions.get(tabId)
      if (session && (session.profileId !== profile.id || session.database !== profile.database)) {
        // Never drop running work or an open transaction silently by switching connection or database.
        if (session.running) throw new StudioError('busy')
        if (session.tx !== 'idle') {
          throw new StudioError('busy', { detail: 'Commit or roll back the open transaction before switching connection or database.' })
        }
        const old = session
        sessions.delete(tabId)
        void old.close()
        session = undefined
      }
      if (session?.running) throw new StudioError('busy')
      if (!session) {
        if (sessions.size >= MAX_SESSIONS) throw new StudioError('too_many_sessions')
        const fresh = new QuerySession(deps.driver, profile, secretFor(profile, created), timeoutSec * 1000, budget, live.hooks(`tab:${tabId}`))
        session = fresh
        sessions.set(tabId, fresh)
        countChanged()
        try {
          await secretFor(profile, created)() // fail fast when a password or sign-in is missing
        } catch (error) {
          if (sessions.get(tabId) === fresh) sessions.delete(tabId)
          await fresh.close()
          countChanged()
          throw error
        }
      }
      const runId = randomUUID()
      const active = session
      await history.begin({ tabId, runId, hash, profileId: profile.id, connection: profile.name, database: profile.database, started: Date.now(), autocommit: input?.autocommit !== false, tx: active.tx }, script.replace(/\s+/g, ' ').trim().slice(0, 100))
      const documentText = typeof input?.documentText === 'string' && input.documentText.length <= 2_000_000 ? input.documentText : null
      const emit = (event: import('../shared/protocol.ts').RunEvent): void => {
        if (event.kind === 'error' && event.at !== null && documentText !== null) {
          const before = documentText.slice(0, event.at)
          event = { ...event, line: before.split('\n').length, column: before.length - before.lastIndexOf('\n') }
        }
        history.event(event)
        orca.panels.post('pg.query.event', event)
      }
      void active
        .run(runId, script, baseOffset, rowLimit, input?.autocommit !== false, emit, tabId)
        .catch((error: unknown) => {
          emit({ tabId, runId, kind: 'error', error: toPublicError(mapError(error)), at: null, statementIndex: 0, notices: [] })
          emit({ tabId, runId, kind: 'done', ms: 0, tx: active.tx, cancelled: false })
        })
      return { runId, statements }
      } finally { starting.delete(tabId) }
    })
  )

  orca.panels.handle('pg.query.cancel', (input) =>
    settle(async () => {
      sessionOf(input?.tabId).cancel()
      return null
    })
  )

  orca.panels.handle('pg.query.page', (input) =>
    settle(async () =>
      sessionOf(input?.tabId).page(String(input?.runId ?? ''), Number(input?.index), Number(input?.offset), Number(input?.limit))
    )
  )

  orca.panels.handle('pg.query.tx', (input) =>
    settle(async () => {
      const action = input?.action === 'commit' ? 'commit' : input?.action === 'rollback' ? 'rollback' : null
      if (!action) throw new StudioError('invalid_profile', { field: 'action' })
      const tx = await sessionOf(input?.tabId).transaction(action)
      history.transaction(tabIdOf(input?.tabId), tx)
      return { tx }
    })
  )

  orca.panels.handle('pg.query.close', (input) =>
    settle(async () => {
      const id = tabIdOf(input?.tabId)
      const session = sessions.get(id)
      if (session?.running || (session && session.tx !== 'idle')) throw new StudioError('busy', { detail: 'Finish the query and commit or roll back before releasing results.' })
      await closeSession(id)
      return null
    })
  )

  // An orphaned session without retained results is released after 30 minutes. Retained results
  // stay available until the person releases them or the worker stops.
  const IDLE_TAB_MS = 30 * 60 * 1000
  const idleSweep = setInterval(() => {
    const now = Date.now()
    for (const [tabId, session] of sessions) {
      if (!history.hasLive(tabId) && !session.running && session.tx === 'idle' && now - session.lastUsed > IDLE_TAB_MS) void closeSession(tabId)
    }
  }, 60 * 1000)
  idleSweep.unref?.()

  void refreshStatusBar()
  orca.log(`PostgreSQL Studio worker ${VERSION} started`)

  return {
    async close() {
      clearInterval(idleSweep)
      sessionPasswords.clear()
      for (const tabId of [...sessions.keys()]) await closeSession(tabId)
      await pools?.closeAll()
    }
  }
}
