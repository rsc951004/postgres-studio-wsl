// Query Tool execution. Each editor tab gets its own single-connection session (like pgAdmin), so
// SET, temp tables and transactions behave as the person expects. Statements run one at a time and
// stop at the first error. Row queries stream through a cursor and stop at the row limit, so a huge
// table is never loaded whole. Values are kept as the exact text PostgreSQL sent.
import { StudioError } from '../../shared/errors.ts'
import type { ConnectionProfile, ResultColumn, RowPage, RunEvent, StatementResult, TxState } from '../../shared/protocol.ts'
import { firstKeyword, splitStatements } from '../../shared/splitter.ts'
import { mayReturnRows } from '../../shared/danger.ts'
import { connectionOptions, mapError, type Driver, type PasswordSource } from './connect.ts'
import type { ConnectionHooks } from './live.ts'
import type { Sql } from './pools.ts'

const BATCH = 500
export const MAX_PAGE_ROWS = 1000
export const MAX_CELL_CHARS = 10_000
const MAX_PAGE_BYTES = 700 * 1024
/** Per-result memory cap: rows past it are not kept (the result is marked truncated). */
export const MAX_RESULT_CHARS = 64 * 1024 * 1024

/** Names for common type OIDs; others are looked up once per session. */
const TYPE_NAMES: Record<number, string> = {
  16: 'boolean', 17: 'bytea', 18: 'char', 19: 'name', 20: 'bigint', 21: 'smallint', 23: 'integer', 25: 'text',
  26: 'oid', 114: 'json', 142: 'xml', 600: 'point', 650: 'cidr', 700: 'real', 701: 'double precision',
  790: 'money', 829: 'macaddr', 869: 'inet', 1000: 'boolean[]', 1005: 'smallint[]', 1007: 'integer[]',
  1009: 'text[]', 1015: 'varchar[]', 1016: 'bigint[]', 1021: 'real[]', 1022: 'double precision[]',
  1042: 'character', 1043: 'varchar', 1082: 'date', 1083: 'time', 1114: 'timestamp', 1184: 'timestamptz',
  1186: 'interval', 1231: 'numeric[]', 1266: 'timetz', 1560: 'bit', 1562: 'varbit', 1700: 'numeric',
  2249: 'record', 2278: 'void', 2950: 'uuid', 3802: 'jsonb', 3807: 'jsonb[]', 2951: 'uuid[]'
}

type Column = { name: string; type: number }
type Stored = { result: StatementResult; rows: (string | null)[][] }
type Running = { runId: string; cancel: () => void; cancelled: boolean }

const decoder = new TextDecoder()
const text = (value: unknown): string | null => {
  if (value === null || value === undefined) return null
  if (value instanceof Uint8Array) return decoder.decode(value)
  return String(value)
}

/** Updates the transaction state from a command tag and its statement text. */
export function nextTxState(state: TxState, command: string, statement: string): TxState {
  const tag = command.toUpperCase()
  if (tag === 'BEGIN' || tag === 'START TRANSACTION') return 'active'
  if (tag === 'ROLLBACK') {
    return /^\s*(rollback|abort)\s+(work\s+|transaction\s+)?to\b/i.test(statement) ? state : 'idle'
  }
  if (tag === 'COMMIT' || tag === 'PREPARE TRANSACTION' || tag === 'COMMIT PREPARED' || tag === 'ROLLBACK PREPARED') return 'idle'
  return state
}

/**
 * One memory budget shared by every Query Tool tab, counted in characters of result text. A tab's
 * previous run is released when it runs again or closes; rows past the budget are not kept.
 */
export class MemoryBudget {
  used = 0
  readonly limit: number
  constructor(limit: number) {
    this.limit = limit
  }
  reserve(chars: number): boolean {
    if (this.used + chars > this.limit) return false
    this.used += chars
    return true
  }
  release(chars: number): void {
    this.used = Math.max(0, this.used - chars)
  }
}

/** A label for a streamed statement's result (the server's tag is not available through a cursor). */
function commandOf(statement: string): string {
  const word = firstKeyword(statement).toUpperCase()
  return word === 'WITH' || word === 'VALUES' || word === 'TABLE' ? 'SELECT' : word || 'SELECT'
}

export class QuerySession {
  readonly profileId: string
  readonly database: string
  readonly #sql: Sql
  readonly #notices: string[] = []
  readonly #types = new Map<number, string>()
  tx: TxState = 'idle'
  #running: Running | null = null
  #latest: { runId: string; results: Stored[] } | null = null
  readonly #budget: MemoryBudget
  /** Characters this session's latest run holds in the shared budget. */
  #held = 0

  /** When the tab last ran, paged or ended a transaction; idle sessions are closed after a while. */
  lastUsed = Date.now()

  constructor(
    driver: Driver,
    profile: ConnectionProfile,
    password: PasswordSource,
    statementTimeoutMs: number,
    budget = new MemoryBudget(MAX_RESULT_CHARS),
    hooks?: ConnectionHooks
  ) {
    this.profileId = profile.id
    this.database = profile.database
    this.#budget = budget
    const options = connectionOptions(profile, password, 1, hooks)
    if (statementTimeoutMs > 0) options.connection.statement_timeout = String(statementTimeoutMs)
    options.onnotice = (notice: { severity?: string; message?: string }) => {
      this.#notices.push(`${notice.severity ?? 'NOTICE'}: ${notice.message ?? ''}`)
    }
    this.#sql = driver(options)
  }

  get running(): boolean {
    return this.#running !== null
  }

  async #typeName(oid: number): Promise<string> {
    const known = TYPE_NAMES[oid] ?? this.#types.get(oid)
    if (known) return known
    try {
      const [row] = await this.#sql`select format_type(${oid}::oid, null) as name`
      const name = String(row?.name ?? oid)
      this.#types.set(oid, name)
      return name
    } catch {
      return String(oid)
    }
  }

  async #columns(columns: Column[] | undefined): Promise<ResultColumn[]> {
    return Promise.all((columns ?? []).map(async (c) => ({ name: c.name, type: await this.#typeName(c.type) })))
  }

  /**
   * Runs a script. Events are reported through `emit`; the promise settles when the run is over.
   * `baseOffset` maps PostgreSQL's error positions back into the editor document.
   */
  async run(runId: string, script: string, baseOffset: number, rowLimit: number, autocommit: boolean, emit: (e: RunEvent) => void, tabId: string): Promise<void> {
    this.lastUsed = Date.now()
    if (this.#running) throw new StudioError('busy')
    const running: Running = { runId, cancelled: false, cancel: () => {} }
    this.#running = running
    this.#budget.release(this.#held)
    this.#held = 0
    this.#latest = { runId, results: [] }
    const started = Date.now()
    const statements = splitStatements(script)
    try {
      if (!autocommit && this.tx === 'idle' && statements.length > 0) {
        await this.#sql.unsafe('begin', [], { prepare: false })
        this.tx = 'active'
        emit({ tabId, runId, kind: 'tx', tx: this.tx, notices: [] })
      }
      for (const [index, statement] of statements.entries()) {
        if (running.cancelled) break
        this.#notices.length = 0
        const t0 = Date.now()
        try {
          const stored = mayReturnRows(statement.text)
            ? await this.#cursorQuery(statement.text, rowLimit, running)
            : await this.#plainQuery(statement.text, rowLimit, running)
          const previousTx = this.tx
          this.tx = nextTxState(this.tx, stored.result.command, statement.text)
          if (this.tx !== previousTx) emit({ tabId, runId, kind: 'tx', tx: this.tx, notices: [] })
          stored.result.index = index
          stored.result.ms = Date.now() - t0
          this.#latest.results.push(stored)
          emit({ tabId, runId, kind: 'statement', result: stored.result, notices: [...this.#notices] })
        } catch (error) {
          const mapped = mapError(error)
          if (this.tx === 'active') this.tx = 'failed'
          const position = Number((error as { position?: unknown })?.position)
          const at = Number.isFinite(position) && position > 0 ? baseOffset + statement.start + position - 1 : null
          if (mapped.code === 'cancelled') running.cancelled = true
          emit({ tabId, runId, kind: 'error', error: { code: mapped.code, message: mapped.message, ...(mapped.sqlstate ? { sqlstate: mapped.sqlstate } : {}), ...(mapped.detail ? { detail: mapped.detail } : {}) }, at, statementIndex: index, notices: [...this.#notices] })
          break
        }
      }
    } finally {
      this.#running = null
      emit({ tabId, runId, kind: 'done', ms: Date.now() - started, tx: this.tx, cancelled: running.cancelled })
    }
  }

  async #cursorQuery(statement: string, rowLimit: number, running: Running): Promise<Stored> {
    const query = this.#sql.unsafe(statement, [], { prepare: false }).raw()
    running.cancel = () => void query.cancel()
    const rows: (string | null)[][] = []
    let truncated = false
    let chars = 0
    let columns: Column[] | undefined
    for await (const batch of query.cursor(BATCH)) {
      columns ??= (batch as unknown as { columns?: Column[] }).columns
      for (const row of batch as unknown as unknown[][]) {
        if (rows.length >= rowLimit || chars > MAX_RESULT_CHARS) {
          truncated = true
          break
        }
        const values = row.map(text)
        let size = 0
        for (const v of values) size += (v?.length ?? 0) + 1
        if (!this.#budget.reserve(size)) {
          truncated = true
          break
        }
        this.#held += size
        chars += size
        rows.push(values)
      }
      if (truncated) break
    }
    columns ??= (query as unknown as { statement?: { columns?: Column[] } }).statement?.columns
    return {
      rows,
      result: { index: 0, command: commandOf(statement), count: truncated ? null : rows.length, columns: await this.#columns(columns), rowCount: rows.length, truncated, ms: 0 }
    }
  }

  async #plainQuery(statement: string, rowLimit: number, running: Running): Promise<Stored> {
    const query = this.#sql.unsafe(statement, [], { prepare: false }).raw()
    running.cancel = () => void query.cancel()
    const result = (await query) as unknown as unknown[][] & { command?: string; count?: number | null; columns?: Column[] }
    const all = Array.isArray(result) ? result : []
    const rows: (string | null)[][] = []
    let truncatedByBudget = false
    for (const row of all.slice(0, rowLimit)) {
      const values = row.map(text)
      const size = values.reduce((n, v) => n + (v?.length ?? 0) + 1, 0)
      if (!this.#budget.reserve(size)) {
        truncatedByBudget = true
        break
      }
      this.#held += size
      rows.push(values)
    }
    return {
      rows,
      result: {
        index: 0,
        command: String(result.command ?? ''),
        count: typeof result.count === 'number' ? result.count : null,
        columns: await this.#columns(result.columns),
        rowCount: rows.length,
        truncated: truncatedByBudget || all.length > rowLimit,
        ms: 0
      }
    }
  }

  cancel(): void {
    if (!this.#running) return
    this.#running.cancelled = true
    this.#running.cancel()
  }

  page(runId: string, index: number, offset: number, limit: number): RowPage {
    this.lastUsed = Date.now()
    if (this.#latest?.runId !== runId) throw new StudioError('not_found')
    const stored = this.#latest.results.find((r) => r.result.index === index)
    if (!stored) throw new StudioError('not_found')
    const start = Math.max(0, Math.floor(offset))
    const count = Math.min(Math.max(1, Math.floor(limit)), MAX_PAGE_ROWS)
    const rows: (string | null)[][] = []
    let bytes = 0
    let clipped = false
    for (const row of stored.rows.slice(start, start + count)) {
      const out = row.map((value) => {
        if (value !== null && value.length > MAX_CELL_CHARS) {
          clipped = true
          return `${value.slice(0, MAX_CELL_CHARS)}…`
        }
        return value
      })
      bytes += out.reduce((n, v) => n + (v?.length ?? 4) + 4, 0)
      rows.push(out)
      if (bytes > MAX_PAGE_BYTES) break
    }
    return { offset: start, rows, clipped }
  }

  async transaction(action: 'commit' | 'rollback'): Promise<TxState> {
    this.lastUsed = Date.now()
    if (this.#running) throw new StudioError('busy')
    try {
      await this.#sql.unsafe(action, [], { prepare: false })
    } catch (error) {
      throw mapError(error)
    }
    this.tx = 'idle'
    return this.tx
  }

  async close(): Promise<void> {
    this.cancel()
    this.#latest = null
    this.#budget.release(this.#held)
    this.#held = 0
    await this.#sql.end({ timeout: 2 }).catch(() => {})
  }
}
