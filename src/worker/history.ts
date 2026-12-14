import type { RunEvent, TxState } from '../shared/protocol.ts'

type Log = { tabId: string; runId: string; hash: string; profileId: string; connection: string; database: string; started: number; status: 'running' | 'finished' | 'failed' | 'cancelled' | 'unknown'; commands: { command: string; count: number | null }[]; omitted: number; tx: TxState; autocommit: boolean; elapsed: number }
export type Snapshot = Log & { events: RunEvent[]; snippet: string; available: boolean }
type Port = { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> }
const KEY = 'query-execution-log-v1'
const LIMIT = 50

/** Persistent summaries deliberately exclude SQL text, server errors, passwords and result rows. */
export class ExecutionHistory {
  #log: Log[] = []
  #live = new Map<string, Snapshot>()
  #failed = new Set<string>()
  #ready: Promise<void>
  #write: Promise<void> = Promise.resolve()
  constructor(private readonly storage: Port) {
    this.#ready = storage.get(KEY).then((value) => {
      if (Array.isArray(value)) this.#log = value.slice(0, LIMIT).filter((x): x is Log => x && typeof x.tabId === 'string' && typeof x.runId === 'string' && typeof x.started === 'number').map((x) => ({ ...x, status: x.status === 'running' ? 'unknown' : x.status }))
    }).catch(() => undefined)
  }
  async ready(): Promise<void> { await this.#ready }
  #persist(): Promise<void> {
    const data = structuredClone(this.#log)
    this.#write = this.#write.catch(() => undefined).then(() => this.storage.set(KEY, data))
    return this.#write
  }
  async begin(log: Omit<Log, 'status' | 'commands' | 'omitted' | 'elapsed'>, snippet: string): Promise<void> {
    await this.ready()
    const item: Log = { ...log, status: 'running', commands: [], omitted: 0, elapsed: 0 }
    const previous = this.#live.get(item.tabId)
    this.#log = [item, ...this.#log].slice(0, LIMIT)
    this.#live.set(item.tabId, { ...item, commands: [], events: [], snippet, available: true })
    try { await this.#persist() } catch (error) {
      this.#log = this.#log.filter((entry) => entry !== item)
      if (this.#live.get(item.tabId)?.runId === item.runId) {
        if (previous) this.#live.set(item.tabId, previous)
        else this.#live.delete(item.tabId)
      }
      throw error
    }
  }
  event(event: RunEvent): void {
    const live = this.#live.get(event.tabId)
    const log = this.#log.find((x) => x.runId === event.runId && x.tabId === event.tabId)
    if (!live || !log || live.runId !== event.runId) return
    if (live.events.length < 3000) live.events.push(event)
    if (event.kind === 'tx') { log.tx = live.tx = event.tx }
    else if (event.kind === 'statement') {
      const command = event.result.command.toUpperCase().replace(/[^A-Z ]/g, '').slice(0, 48)
      if (log.commands.length < 200) log.commands.push({ command, count: event.result.count })
      else log.omitted++
      live.commands = [...log.commands]
      live.omitted = log.omitted
    } else if (event.kind === 'error') { this.#failed.add(event.runId) }
    else {
      log.elapsed = live.elapsed = event.ms
      log.tx = live.tx = event.tx
      log.status = live.status = event.cancelled ? 'cancelled' : this.#failed.has(event.runId) ? 'failed' : 'finished'
      this.#failed.delete(event.runId)
    }
    void this.#persist().catch(() => undefined)
  }
  transaction(tabId: string, tx: TxState): void {
    const live = this.#live.get(tabId)
    const log = this.#log.find((x) => x.tabId === tabId && x.runId === live?.runId)
    if (live && log) { live.tx = log.tx = tx; void this.#persist().catch(() => undefined) }
  }
  async list(): Promise<Snapshot[]> {
    await this.ready()
    return this.#log.map((item) => {
      const live = this.#live.get(item.tabId)
      return live?.runId === item.runId ? structuredClone(live) : { ...structuredClone(item), events: [], snippet: '', available: false }
    })
  }
  hasLive(tabId: string): boolean { return this.#live.has(tabId) }
  release(tabId: string): void { this.#live.delete(tabId) }
}
