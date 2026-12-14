// Query Tool (custom editor for .pgsql, optional for .sql). CodeMirror with the PostgreSQL dialect; a
// connection picker that writes only the connection's name into the first line; autocompletion from
// the real schema; and execution in the tab's own session: F5 / Ctrl+Enter run the selection or the
// whole script, Alt+F5 the statement at the cursor, Stop cancels, and Commit/Rollback end a transaction.
import { Compartment, EditorSelection, EditorState, Prec } from '@codemirror/state'
import { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter, drawSelection } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, toggleComment } from '@codemirror/commands'
import { bracketMatching, indentOnInput } from '@codemirror/language'
import { autocompletion, completionKeymap, closeBrackets } from '@codemirror/autocomplete'
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search'
import { sql, PostgreSQL } from '@codemirror/lang-sql'
import type { CompletionSchema, ProfileView, Result, RunEvent, TxState } from '../shared/protocol.ts'
import { statementAt } from '../shared/splitter.ts'
import { studioTheme } from './theme.ts'
import { databaseChange, headerChange, readConnectionName, readDatabaseName } from './header.ts'
import { defaultSchemaOf, describeSchema, toNamespace } from './completion.ts'
import { Results } from './results.ts'
import { confirmDangers } from './confirm.ts'
import { needsConfirm, writesIn } from '../shared/danger.ts'
import type { Snapshot } from '../worker/history.ts'

const $ = (id: string): HTMLElement | null => document.getElementById(id)
const picker = $('connection') as HTMLSelectElement | null
const dbPicker = $('database') as HTMLSelectElement | null
const badges = $('badges')
const statusEl = $('status')
const positionEl = $('position')
const txEl = $('tx')
const rowsEl = $('rows')
const timeEl = $('time')
const runButton = $('run') as HTMLButtonElement | null
const runAtButton = $('run-at') as HTMLButtonElement | null
const stopButton = $('stop') as HTMLButtonElement | null
const commitButton = $('commit') as HTMLButtonElement | null
const rollbackButton = $('rollback') as HTMLButtonElement | null
const autocommitBox = $('autocommit') as HTMLInputElement | null
const refreshButton = $('refresh-schema') as HTMLButtonElement | null
const recentPicker = $('recent-executions') as HTMLSelectElement | null
const attachButton = $('attach-execution') as HTMLButtonElement | null
const releaseButton = $('release-execution') as HTMLButtonElement | null

/** This editor tab's own session id; the worker keeps one database connection per tab. */
let TAB_ID: string = crypto.randomUUID()

function setText(node: HTMLElement | null, text: string): void {
  if (node) node.textContent = text
}

function badge(text: string, kind: string): HTMLElement {
  const b = document.createElement('span')
  b.className = `badge ${kind}`
  b.textContent = text
  return b
}

async function request<T>(promise: Promise<Result<T>>): Promise<Result<T>> {
  try {
    return await promise
  } catch {
    return { ok: false, error: { code: 'internal', message: 'The plugin worker did not answer. Try again.' } }
  }
}

/** The "Confirm destructive statements" setting; on unless the person turned it off. */
async function confirmDestructive(): Promise<boolean> {
  try {
    return ((await orca.settings.get()) as Record<string, unknown>).confirmDestructive !== false
  } catch {
    return true
  }
}

const language = new Compartment()
const sqlLanguage = (schema?: CompletionSchema) => {
  if (!schema) return sql({ dialect: PostgreSQL, upperCaseKeywords: false })
  const defaultSchema = defaultSchemaOf(schema)
  return sql({ dialect: PostgreSQL, upperCaseKeywords: false, schema: toNamespace(schema), ...(defaultSchema ? { defaultSchema } : {}) })
}

let profiles: ProfileView[] = []
let current: ProfileView | null = null
let schemaFor: string | null = null
/** Database named in the file header (null: the connection's own). */
let boundDb: string | null = null
let databases: string[] = []
/** The database queries run in: the header's choice, else the connection's own. */
const database = (): string => boundDb ?? current?.database ?? ''
let runId: string | null = null
let attachedAvailable = false
let tx: TxState = 'idle'
let totalRows = 0

const results = new Results((index, offset, limit) =>
  request(orca.plugin.request('pg.query.page', { tabId: TAB_ID, runId: runId ?? '', index, offset, limit }))
)

function setRunning(on: boolean): void {
  if (runButton) runButton.disabled = on
  if (runAtButton) runAtButton.disabled = on
  if (stopButton) stopButton.disabled = !on
  if (on) setText(statusEl, 'Running…')
  updateTx()
}

function updateTx(): void {
  const running = stopButton ? !stopButton.disabled : false
  if (commitButton) commitButton.disabled = running || tx !== 'active'
  if (rollbackButton) rollbackButton.disabled = running || tx === 'idle'
  if (releaseButton) releaseButton.disabled = running || tx !== 'idle' || !runId || !attachedAvailable
  if (txEl) {
    txEl.textContent = tx === 'idle' ? '' : tx === 'active' ? 'Transaction open' : 'Transaction failed: roll back'
    txEl.className = `tx ${tx}`
  }
}

async function main(): Promise<void> {
  const session = await orca.document!.session()

  const lineCol = (offset: number): string => {
    const line = view.state.doc.lineAt(Math.min(offset, view.state.doc.length))
    return `line ${line.number}, column ${offset - line.from + 1}`
  }

  const run = async (scope: 'auto' | 'statement'): Promise<boolean> => {
    if (!current) {
      results.reset()
      results.message('Pick a connection first (toolbar, top left).', 'error')
      results.finish()
      return true
    }
    if (stopButton && !stopButton.disabled) return true
    const state = view.state
    const range = state.selection.main
    let text: string
    let base: number
    if (scope === 'statement') {
      const statement = statementAt(state.doc.toString(), range.head)
      if (!statement) return true
      text = statement.text
      base = statement.start
    } else if (!range.empty) {
      text = state.sliceDoc(range.from, range.to)
      base = range.from
    } else {
      text = state.doc.toString()
      base = 0
    }
    // Confirm dangerous statements first. The worker checks again and refuses unconfirmed ones.
    const target = current
    const found = needsConfirm(text, target.production, await confirmDestructive())
    if (found.length && !(await confirmDangers(target.name, found, target.production))) {
      results.reset()
      results.message('Not run: cancelled at the confirmation.', 'muted')
      results.finish()
      view.focus()
      return true
    }
    results.reset()
    if (target.readOnly && writesIn(text) > 0) {
      results.message('This connection is read-only: the server will refuse statements that change data.', 'muted')
    }
    totalRows = 0
    setText(rowsEl, '')
    setText(timeEl, '')
    setRunning(true)
    let hash: string
    try { hash = await documentHash(state.doc.toString()) } catch {
      setRunning(false)
      results.message('Could not identify this document; nothing was executed.', 'error')
      results.finish()
      return true
    }
    const started = await request(
      orca.plugin.request(
        'pg.query.run',
        {
          tabId: TAB_ID,
          profileId: target.id,
          documentHash: hash,
          documentText: state.doc.toString(),
          ...(database() !== target.database ? { database: database() } : {}),
          sql: text,
          baseOffset: base,
          autocommit: autocommitBox?.checked !== false,
          confirm: found.length > 0
        },
        { timeoutMs: 60_000 }
      )
    )
    if (!started.ok) {
      setRunning(false)
      results.error(started.error, '')
      if (started.error.code === 'password_required' || started.error.code === 'signin_required') {
        results.message('Connect to this server in the PostgreSQL panel first (it asks for the password or sign-in).', 'muted')
      }
      results.finish()
      setText(statusEl, 'Not run')
      return true
    }
    runId = started.data.runId
    attachedAvailable = true
    if (started.data.statements === 0) results.message('Nothing to run.', 'muted')
    await refreshHistory(false)
    return true
  }

  let snapshots: Snapshot[] = []
  let startedAt: number | null = null
  setInterval(() => { if (startedAt !== null) setText(timeEl, `${Math.max(0, Date.now() - startedAt)} ms`) }, 1000)
  let refreshSeq = 0
  async function documentHash(text: string): Promise<string> {
    if (crypto.subtle) {
      const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
      return Array.from(new Uint8Array(bytes), (value) => value.toString(16).padStart(2, '0')).join('')
    }
    const result = await request(orca.plugin.request('pg.query.fingerprint', { text }))
    if (!result.ok) throw new Error('Fingerprint unavailable')
    return result.data
  }
  function applySnapshot(snapshot: Snapshot): void {
    TAB_ID = snapshot.available ? snapshot.tabId : crypto.randomUUID()
    attachedAvailable = snapshot.available
    runId = snapshot.runId
    if (recentPicker) recentPicker.value = snapshot.runId
    results.reset()
    totalRows = 0
    tx = snapshot.tx
    if (autocommitBox) autocommitBox.checked = snapshot.autocommit
    for (const event of snapshot.events) {
      if (event.kind !== 'done') for (const notice of event.notices) results.message(notice, 'notice')
      if (event.kind === 'statement') {
        const r = event.result
        results.message(`✓ ${r.command}${r.count === null ? '' : ` ${r.count}`} · ${r.ms} ms${r.truncated ? ' (truncated)' : ''}`, 'ok')
        if (r.columns.length) totalRows += r.rowCount
        results.add(r)
      } else if (event.kind === 'error') {
        results.error(event.error, event.line !== undefined && event.column !== undefined ? `line ${event.line}, column ${event.column}` : event.at === null ? `statement ${event.statementIndex + 1}` : lineCol(event.at))
      }
    }
    if (!snapshot.available) {
      for (const item of snapshot.commands) results.message(`✓ ${item.command}${item.count === null ? '' : ` ${item.count}`}`, 'ok')
      if (snapshot.omitted) results.message(`${snapshot.omitted} additional statements are not retained in the compact history.`, 'muted')
      results.message(snapshot.status === 'unknown' ? 'The worker restarted during this execution; outcome unknown. Do not rerun without checking the database.' : 'Result rows and transaction state are no longer available after the worker stopped.', 'muted')
    }
    const running = snapshot.available && snapshot.status === 'running'
    startedAt = running ? snapshot.started : null
    setRunning(running)
    if (!running) results.finish()
    const elapsed = running ? Date.now() - snapshot.started : snapshot.elapsed
    setText(timeEl, `${Math.max(0, elapsed)} ms`)
    setText(rowsEl, totalRows ? `${totalRows} rows` : '')
    const label = snapshot.status === 'unknown' ? 'Outcome unknown' : snapshot.status === 'failed' ? 'Failed' : snapshot.status === 'cancelled' ? 'Cancelled' : running ? 'Running…' : 'Done'
    setText(statusEl, `${label} · ${snapshot.connection} / ${snapshot.database}`)
    if (!snapshot.available) { tx = 'idle'; updateTx() }
  }
  async function refreshHistory(auto: boolean): Promise<void> {
    const seq = ++refreshSeq
    let list: Snapshot[]
    try { list = await orca.plugin.request('pg.query.history') } catch { return }
    if (seq !== refreshSeq) return
    snapshots = list
    if (recentPicker) {
      const selected = recentPicker.value
      recentPicker.replaceChildren(new Option('Choose an execution…', ''), ...list.map((item) => new Option(
        `${new Date(item.started).toLocaleString()} · ${item.connection} / ${item.database} · ${item.snippet || '(SQL unavailable)'} · ${item.status}`, item.runId)))
      if (list.some((item) => item.runId === selected)) recentPicker.value = selected
    }
    if (auto && current) {
      let hash: string
      try { hash = await documentHash(view.state.doc.toString()) } catch { setText(statusEl, 'Choose a recent execution to attach.'); return }
      if (seq !== refreshSeq) return
      const matches = list.filter((item) => item.hash === hash && item.profileId === current?.id && item.database === database())
      if (matches.length === 1) { applySnapshot(matches[0]!); return }
      if (list.length) setText(statusEl, 'Choose a recent execution to attach; no unique match.')
    } else if (!auto && runId) {
      const found = list.find((item) => item.tabId === TAB_ID && item.runId === runId)
      if (found) applySnapshot(found)
      else if (startedAt !== null) { startedAt = null; setRunning(false); results.message('Execution state is unavailable; outcome unknown. Check the database before retrying.', 'error'); setText(statusEl, 'Outcome unknown') }
    }
  }
  const onEvent = (event: RunEvent): void => {
    if (event.tabId === TAB_ID && event.runId === runId) void refreshHistory(false)
    else if (!runId) void refreshHistory(true)
  }

  const view = new EditorView({
    parent: $('editor')!,
    state: EditorState.create({
      doc: session.value,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        history(),
        drawSelection(),
        highlightActiveLine(),
        indentOnInput(),
        bracketMatching(),
        closeBrackets(),
        highlightSelectionMatches(),
        autocompletion({ activateOnTyping: true }),
        language.of(sqlLanguage()),
        studioTheme(),
        EditorState.readOnly.of(session.readOnly),
        Prec.highest(
          keymap.of([
            { key: 'F5', run: () => (void run('auto'), true), preventDefault: true },
            { key: 'Mod-Enter', run: () => (void run('auto'), true), preventDefault: true },
            { key: 'Alt-F5', run: () => (void run('statement'), true), preventDefault: true },
            { key: 'Mod-/', run: toggleComment }
          ])
        ),
        keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, ...completionKeymap]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            session.change(update.state.doc.toString())
            void bindConnection(update.state.doc.toString())
          }
          if (update.selectionSet || update.docChanged) {
            const head = update.state.selection.main.head
            const line = update.state.doc.lineAt(head)
            setText(positionEl, `Ln ${line.number}, Col ${head - line.from + 1}`)
          }
        })
      ]
    })
  })

  const loadSchema = async (force = false): Promise<void> => {
    if (!current) return
    const key = `${current.id}|${database()}`
    if (!force && schemaFor === key) return
    const target = current
    const db = database()
    schemaFor = key
    if (!runId) setText(statusEl, 'Loading schema for autocomplete…')
    const result = await request(
      orca.plugin.request('pg.editor.schema', { id: target.id, database: db }, { timeoutMs: 60_000 })
    )
    if (current?.id !== target.id || database() !== db) return
    if (!result.ok) {
      schemaFor = null
      if (!runId) setText(statusEl, 'Autocomplete: keywords only (connect in the PostgreSQL panel for table names)')
      view.dispatch({ effects: language.reconfigure(sqlLanguage()) })
      return
    }
    view.dispatch({ effects: language.reconfigure(sqlLanguage(result.data)) })
    if (!runId) setText(statusEl, describeSchema(result.data))
  }

  const renderPicker = (): void => {
    if (!picker) return
    const wanted = readConnectionName(view.state.doc.toString())
    const options: HTMLOptionElement[] = [new Option('Choose a connection…', '')]
    for (const p of profiles) options.push(new Option(p.name, p.id, false, p.id === current?.id))
    if (wanted && !current) options.push(new Option(`Unknown: ${wanted}`, '__unknown__', false, true))
    picker.replaceChildren(...options)
    if (!current && !wanted) picker.value = ''
  }

  const renderBadges = (): void => {
    if (!badges) return
    const list: HTMLElement[] = []
    if (current?.production) list.push(badge('Production', 'danger'))
    if (current?.readOnly) list.push(badge('Read-only', ''))
    if (current) list.push(badge(current.host, 'muted'))
    badges.replaceChildren(...list)
    document.body.dataset.color = current?.color ?? 'none'
    document.body.classList.toggle('production', current?.production === true)
  }

  /** Fills the Database dropdown from the server's list (or just the connection's own database). */
  const loadDatabases = async (): Promise<void> => {
    if (!dbPicker) return
    if (!current) {
      databases = []
      dbPicker.replaceChildren(new Option('—', ''))
      dbPicker.disabled = true
      return
    }
    const target = current
    databases = [target.database]
    renderDatabases()
    const result = await request(orca.plugin.request('pg.browser.children', { id: target.id, ref: { kind: 'server' } }, { timeoutMs: 60_000 }))
    if (current?.id !== target.id) return
    if (result.ok) {
      databases = [...new Set([target.database, ...result.data.nodes.map((n) => n.label)])].sort()
      renderDatabases()
    }
  }

  const renderDatabases = (): void => {
    if (!dbPicker || !current) return
    const selected = database()
    const names = databases.includes(selected) ? databases : [...databases, selected]
    dbPicker.replaceChildren(
      ...names.map((n) => new Option(n === current?.database ? `${n} (default)` : n, n, false, n === selected))
    )
    dbPicker.disabled = session.readOnly
  }

  async function bindConnection(doc: string): Promise<void> {
    const wanted = readConnectionName(doc)
    const next = wanted ? profiles.find((p) => p.name.toLowerCase() === wanted.toLowerCase()) ?? null : null
    const db = readDatabaseName(doc)
    if (next?.id === current?.id && (next !== null || wanted === null)) {
      // Same connection: only the database line may have changed.
      if (db !== boundDb) {
        boundDb = db
        if (!runId) tx = 'idle'
        updateTx()
        renderDatabases()
        void loadSchema()
      }
      return
    }
    boundDb = db
    current = next
    void loadDatabases()
    if (!runId) tx = 'idle'
    // Production connections start with auto-commit off, so changes need an explicit Commit.
    if (autocommitBox) autocommitBox.checked = !next?.production
    updateTx()
    renderPicker()
    renderBadges()
    if (wanted && !next) setText(statusEl, `No connection named “${wanted}”`)
    else if (!next) setText(statusEl, 'No connection: choose one in the toolbar')
    void loadSchema()
  }

  const loadProfiles = async (): Promise<void> => {
    try {
      profiles = await orca.plugin.request('pg.profiles.list')
    } catch {
      profiles = []
    }
    current = null
    schemaFor = null
    await bindConnection(view.state.doc.toString())
    renderPicker()
    if (!current) {
      const wanted = readConnectionName(view.state.doc.toString())
      setText(statusEl, wanted ? `No connection named “${wanted}”` : 'No connection: choose one in the toolbar')
    }
  }

  picker?.addEventListener('change', () => {
    const chosen = profiles.find((p) => p.id === picker.value)
    if (!chosen || session.readOnly) {
      renderPicker()
      return
    }
    view.dispatch({ changes: headerChange(view.state.doc.toString(), chosen.name) })
    view.focus()
  })

  dbPicker?.addEventListener('change', () => {
    if (!current || session.readOnly) return
    const chosen = dbPicker.value
    // The connection's own database needs no line; any other is written as `-- database: <name>`.
    const change = databaseChange(view.state.doc.toString(), chosen === current.database ? null : chosen)
    if (change.from !== change.to || change.insert) view.dispatch({ changes: change })
    view.focus()
  })

  runButton?.addEventListener('click', () => void run('auto'))
  runAtButton?.addEventListener('click', () => void run('statement'))
  stopButton?.addEventListener('click', () => void request(orca.plugin.request('pg.query.cancel', { tabId: TAB_ID })))
  const endTx = async (action: 'commit' | 'rollback'): Promise<void> => {
    const result = await request(orca.plugin.request('pg.query.tx', { tabId: TAB_ID, action }))
    if (result.ok) {
      tx = result.data.tx
      results.message(action === 'commit' ? '✓ COMMIT' : '✓ ROLLBACK', 'ok')
    } else results.error(result.error, '')
    results.tab('messages')
    updateTx()
  }
  commitButton?.addEventListener('click', () => void endTx('commit'))
  rollbackButton?.addEventListener('click', () => void endTx('rollback'))
  refreshButton?.addEventListener('click', () => void loadSchema(true))

  session.onReplace((value) => {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } })
  })
  orca.plugin.on('pg.changed', ({ reason }) => {
    if (reason === 'profiles') void loadProfiles()
  })
  orca.plugin.on('pg.query.event', onEvent)
  releaseButton?.addEventListener('click', () => {
    void request(orca.plugin.request('pg.query.close', { tabId: TAB_ID })).then((result) => {
      if (result.ok) void refreshHistory(false)
      else results.error(result.error, '')
    })
  })
  $('refresh-executions')?.addEventListener('click', () => void refreshHistory(false))
  setInterval(() => { if (startedAt !== null) void refreshHistory(false) }, 5000)
  attachButton?.addEventListener('click', () => {
    const selected = snapshots.find((item) => item.runId === recentPicker?.value)
    if (selected) applySnapshot(selected)
  })

  updateTx()
  await loadProfiles()
  await refreshHistory(true)
  view.focus()
}

main().catch((error: unknown) => {
  results.message(`Editor failed to start: ${String((error as Error)?.message ?? error)}`, 'error')
})
