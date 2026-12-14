// The panel/editor <-> worker contract, declared once and read by every side.
import type { PublicError } from './errors.ts'

export const VERSION = '0.2.0'

export type Result<T> = { ok: true; data: T } | { ok: false; error: PublicError }

export type StudioState = {
  version: string
  /** Database connections open right now (as pg_stat_activity would show them). */
  connected: number
  /** Of those: the object browser's, and the Query Tool tabs'. */
  browser: number
  tabs: number
  /** How Orca protects secrets on this machine; passwords can only be remembered with os-keyring. */
  keyring: 'os-keyring' | 'unavailable' | 'unknown'
}

export const TLS_MODES = ['verify-full', 'verify-ca', 'disable'] as const
export type TlsMode = (typeof TLS_MODES)[number]

export const COLORS = ['none', 'blue', 'green', 'orange', 'red', 'purple'] as const
export type ProfileColor = (typeof COLORS)[number]

export type PasswordAuth = { kind: 'password'; remember: boolean }
export type EntraAuth = {
  kind: 'entra'
  source: 'azure-cli' | 'browser'
  scope: 'azure-flexible' | 'cosmos' | 'custom'
  customScope?: string
}
export type AuthConfig = PasswordAuth | EntraAuth

/** A saved connection. Holds no secrets: passwords live in the OS keyring, keyed by id. */
export type ConnectionProfile = {
  id: string
  name: string
  host: string
  port: number
  database: string
  user: string
  auth: AuthConfig
  tls: { mode: TlsMode; caPem?: string }
  readOnly: boolean
  production: boolean
  color: ProfileColor
}

/** What the panel sends to create or update a profile (no id when new). */
export type ProfileDraft = Omit<ConnectionProfile, 'id'> & { id?: string }

export type ProfileView = ConnectionProfile & {
  /** A password is saved in the OS keyring for this profile. */
  hasPassword: boolean
}

export type ConnectionTest = {
  serverVersion: string
  user: string
  database: string
  tls: { version: string; cipher: string } | null
  ms: number
}

/** `password`: a new password to remember (when auth.remember), null to forget it, absent to keep. */
export type SaveProfileInput = { profile: ProfileDraft; password?: string | null }

/** Test a saved profile by id, or an unsaved draft; `password` is used once and never stored. */
export type TestProfileInput = { id?: string; draft?: ProfileDraft; password?: string }

export const FOLDERS = ['tables', 'views', 'matviews', 'foreign', 'functions', 'sequences'] as const
export type FolderKind = (typeof FOLDERS)[number]
export const REL_FOLDERS = ['columns', 'indexes', 'constraints'] as const
export type RelFolderKind = (typeof REL_FOLDERS)[number]
export type RelationKind = 'table' | 'partitioned' | 'view' | 'matview' | 'foreign'

/** Where a tree node sits. The worker validates every field before it reaches a catalog query. */
export type NodeRef =
  | { kind: 'server' }
  | { kind: 'database'; db: string }
  | { kind: 'schema'; db: string; schema: string }
  | { kind: 'folder'; db: string; schema: string; folder: FolderKind }
  | { kind: 'relation'; db: string; schema: string; name: string; relkind: RelationKind }
  | { kind: 'relfolder'; db: string; schema: string; name: string; folder: RelFolderKind }

export type NodeIcon =
  | 'database'
  | 'schema'
  | 'folder'
  | 'table'
  | 'view'
  | 'matview'
  | 'foreign'
  | 'function'
  | 'sequence'
  | 'column'
  | 'key'
  | 'index'
  | 'constraint'

export type TreeNode = {
  label: string
  icon: NodeIcon
  /** Muted text after the label: a type, a row estimate, a count. */
  detail?: string
  /** Present when the node can be expanded. */
  ref?: NodeRef
  /** Quoted, qualified name for "Copy name". */
  qualified?: string
}

export type TreeChildren = { nodes: TreeNode[]; truncated: boolean }

/** Schema → table → columns, for editor autocompletion. */
export type CompletionSchema = {
  database: string
  schemas: Record<string, Record<string, string[]>>
  truncated: boolean
}

export type TxState = 'idle' | 'active' | 'failed'

export type ResultColumn = { name: string; type: string }

/** One statement's outcome. Rows are fetched separately, in pages. */
export type StatementResult = {
  index: number
  command: string
  /** Rows returned (row queries) or affected (INSERT/UPDATE/DELETE…). */
  count: number | null
  columns: ResultColumn[]
  /** Rows held in the worker for this result (≤ the row limit). */
  rowCount: number
  /** More rows existed than the row limit allowed. */
  truncated: boolean
  ms: number
}

export type RunEvent =
  | { tabId: string; runId: string; kind: 'tx'; tx: TxState; notices: string[] }
  | { tabId: string; runId: string; kind: 'statement'; result: StatementResult; notices: string[] }
  | {
      tabId: string
      runId: string
      kind: 'error'
      error: PublicError
      /** Offset of the error in the editor document, when PostgreSQL reported a position. */
      at: number | null
      line?: number
      column?: number
      statementIndex: number
      notices: string[]
    }
  | { tabId: string; runId: string; kind: 'done'; ms: number; tx: TxState; cancelled: boolean }

export type RunInput = {
  tabId: string
  profileId: string
  documentHash?: string
  documentText?: string
  /** Database to run in; the connection's own database when absent. */
  database?: string
  sql: string
  /** Where `sql` starts in the editor document, to map error positions back. */
  baseOffset: number
  autocommit: boolean
  /** The person confirmed this script's dangerous statements (production connections only). */
  confirm?: boolean
}

/** A page of rows: every value is the text PostgreSQL sent (null stays null), long values clipped. */
export type RowPage = { offset: number; rows: (string | null)[][]; clipped: boolean }

declare module 'orca' {
  interface PluginRequests {
    'pg.state': { output: StudioState }
    'pg.profiles.list': { output: ProfileView[] }
    'pg.profiles.save': { input: SaveProfileInput; output: Result<ProfileView> }
    'pg.profiles.delete': { input: { id: string }; output: Result<null> }
    'pg.profiles.test': { input: TestProfileInput; output: Result<ConnectionTest> }
    /** Starts Microsoft browser sign-in for a profile; answers the URL for the panel to open. */
    'pg.auth.signIn': { input: { id: string }; output: Result<{ url: string }> }
    /** Forgets every Microsoft account and refresh token the plugin holds. */
    'pg.auth.signOut': { output: Result<null> }
    /** Which Entra options are configured (no secrets). */
    'pg.auth.info': { output: { browserConfigured: boolean; tenant: string } }
    /** Opens the object browser's connection for a profile (password used for this session only). */
    'pg.browser.connect': { input: { id: string; password?: string }; output: Result<{ serverVersion: string }> }
    /** Closes every connection the plugin holds for a profile. */
    'pg.browser.disconnect': { input: { id: string }; output: Result<null> }
    /** Profiles with an open object-browser connection. */
    'pg.browser.connected': { output: string[] }
    /** Children of a tree node. */
    'pg.browser.children': { input: { id: string; ref: NodeRef }; output: Result<TreeChildren> }
    /** The exact row count of a table, counted on request (read-only, 30 s limit). */
    'pg.browser.count': { input: { id: string; ref: NodeRef }; output: Result<{ count: string }> }
    /** Tables and columns of a profile's database, for autocompletion in the Query Tool. */
    'pg.editor.schema': { input: { id: string; database?: string }; output: Result<CompletionSchema> }
    /** Creates a query file for a tree node in the focused workspace and opens it in the Query Tool. */
    'pg.editor.open': { input: { id: string; ref: NodeRef; mode: 'query' | 'data' }; output: Result<{ path: string }> }
    /** Starts running SQL in a Query Tool tab's own session; progress arrives as `pg.query.event`. */
    'pg.query.fingerprint': { input: { text: string }; output: Result<string> }
    'pg.query.history': { output: import('../worker/history.ts').Snapshot[] }
    'pg.query.run': { input: RunInput; output: Result<{ runId: string; statements: number }> }
    /** Cancels the running statement of a tab. */
    'pg.query.cancel': { input: { tabId: string }; output: Result<null> }
    /** Rows of one result of the latest run. */
    'pg.query.page': { input: { tabId: string; runId: string; index: number; offset: number; limit: number }; output: Result<RowPage> }
    /** Commit or roll back the tab's open transaction. */
    'pg.query.tx': { input: { tabId: string; action: 'commit' | 'rollback' }; output: Result<{ tx: TxState }> }
    /** Closes a tab's session (tab closed). */
    'pg.query.close': { input: { tabId: string }; output: Result<null> }
  }
  interface PluginPanelEvents {
    /** Something changed (connections, profiles); panels and editors reload what they show. */
    'pg.changed': { reason: string }
    /** A browser sign-in finished. */
    'pg.signin': { profileId: string; ok: boolean; message?: string }
    /** Progress of a Query Tool run. */
    'pg.query.event': RunEvent
  }
}
