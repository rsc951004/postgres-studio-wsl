// Sidebar panel: object browser (M3) and connection manager (M1–M2). The panel never sees a saved
// password or a token; a password typed here is handed to the worker once and cleared.
import type { PublicError } from '../shared/errors.ts'
import type { ProfileView, Result, StudioState } from '../shared/protocol.ts'
import { el } from './dom.ts'
import { profileForm, type FormContext, type FormState } from './views/form.ts'
import { connectionList, signInListeners } from './views/list.ts'
import { objectBrowser } from './views/tree.ts'
import { importView } from './views/import.ts'

const root = document.getElementById('app')
const REQUEST_TIMEOUT = 60_000
type View = 'browser' | 'connections' | 'form' | 'import'
let view: View = 'browser'
// Ignore completed requests for a view the user has already left or refreshed.
let revision = 0
const footer = el('footer', { className: 'muted small' })
const DRAFT_KEY = 'connection-form-draft-v1'
let draftWrites: Promise<void> = Promise.resolve()
function saveDraft(value: { id: string | null; state: FormState } | null): void {
  // Serialize writes so an old keystroke cannot overwrite a newer one or resurrect a closed form.
  draftWrites = draftWrites.catch(() => undefined).then(() => value === null ? orca.storage.delete(DRAFT_KEY) : orca.storage.set(DRAFT_KEY, value))
  void draftWrites.catch(() => {
    const message = root?.querySelector<HTMLElement>('.form-message')
    if (message) { message.className = 'form-message error'; message.textContent = 'Draft could not be saved for recovery. Keep this panel open.' }
  })
}


async function safely<T>(request: Promise<Result<T>>): Promise<Result<T>> {
  try {
    return await request
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code
    const failure: PublicError = {
      code: 'internal',
      message: `The plugin worker did not answer${typeof code === 'string' ? ` (${code})` : ''}. Try again.`
    }
    return { ok: false, error: failure }
  }
}

async function openExternal(url: string): Promise<boolean> {
  if (!orca.shell) return false
  return (await orca.shell.openExternal(url)).opened
}

function tabs(active: 'browser' | 'connections'): HTMLElement {
  const tab = (id: 'browser' | 'connections', label: string): HTMLElement =>
    el('button', {
      className: `tab${active === id ? ' selected' : ''}`,
      text: label,
      attrs: { type: 'button', role: 'tab', 'aria-selected': String(active === id) },
      on: { click: () => void (id === 'browser' ? renderBrowser() : renderList()) }
    })
  return el('nav', { className: 'tabs', attrs: { role: 'tablist' } }, [tab('browser', 'Browser'), tab('connections', 'Connections')])
}

function show(...nodes: Node[]): void {
  root?.replaceChildren(el('h1', { text: 'PostgreSQL Studio' }), ...nodes)
}

async function updateFooter(): Promise<StudioState | null> {
  try {
    const state = await orca.plugin.request('pg.state')
    footer.textContent = `v${state.version} · ${state.connected} open connection${state.connected === 1 ? '' : 's'}`
    footer.title = `Open right now: ${state.browser} for the object browser, ${state.tabs} for Query Tool tabs. Idle connections close after a minute.`
    return state
  } catch {
    return null
  }
}

async function load(): Promise<{ profiles: ProfileView[]; ctx: FormContext; connected: string[] } | null> {
  try {
    const [state, profiles, auth, connected] = await Promise.all([
      updateFooter(),
      orca.plugin.request('pg.profiles.list'),
      orca.plugin.request('pg.auth.info'),
      orca.plugin.request('pg.browser.connected')
    ])
    return { profiles, connected, ctx: { keyringOk: state?.keyring === 'os-keyring', browserConfigured: auth.browserConfigured } }
  } catch {
    return null
  }
}

async function renderBrowser(): Promise<void> {
  view = 'browser'
  const current = ++revision
  const data = await load()
  if (current !== revision) return
  if (!data) {
    show(el('p', { className: 'error', text: 'Could not reach the plugin worker.' }))
    return
  }
  show(
    tabs('browser'),
    objectBrowser(data.profiles, data.connected, {
      connect: (id, password) =>
        safely(orca.plugin.request('pg.browser.connect', password ? { id, password } : { id }, { timeoutMs: REQUEST_TIMEOUT })),
      disconnect: (id) => safely(orca.plugin.request('pg.browser.disconnect', { id })).finally(() => void updateFooter()),
      // Expanding or refreshing a node also re-reads the open-connection count in the footer.
      children: (id, ref) =>
        safely(orca.plugin.request('pg.browser.children', { id, ref }, { timeoutMs: REQUEST_TIMEOUT })).finally(() => void updateFooter()),
      count: (id, ref) => safely(orca.plugin.request('pg.browser.count', { id, ref }, { timeoutMs: REQUEST_TIMEOUT })),
      open: (id, ref, mode) => safely(orca.plugin.request('pg.editor.open', { id, ref, mode })),
      manage: () => void renderList()
    }),
    footer
  )
}

async function renderList(): Promise<void> {
  view = 'connections'
  const current = ++revision
  const data = await load()
  if (current !== revision) return
  if (!data) {
    show(el('p', { className: 'error', text: 'Could not reach the plugin worker.' }))
    return
  }
  show(
    tabs('connections'),
    connectionList(data.profiles, {
      add: () => renderForm(null, data.ctx),
      import: () => renderImport(data.ctx),
      edit: (profile) => renderForm(profile, data.ctx),
      remove: (id) => safely(orca.plugin.request('pg.profiles.delete', { id })),
      test: (id, password) =>
        safely(orca.plugin.request('pg.profiles.test', password ? { id, password } : { id }, { timeoutMs: REQUEST_TIMEOUT })),
      signIn: (id) => safely(orca.plugin.request('pg.auth.signIn', { id }, { timeoutMs: REQUEST_TIMEOUT })),
      openExternal,
      signOut: () => safely(orca.plugin.request('pg.auth.signOut'))
    }),
    footer
  )
}

function renderImport(ctx: FormContext): void {
  view = 'import'
  ++revision
  show(importView(ctx.keyringOk, {
    save: (profile, password) => safely(orca.plugin.request('pg.profiles.save', password === undefined ? { profile } : { profile, password })),
    done: () => void renderList()
  }))
}

function renderForm(existing: ProfileView | null, ctx: FormContext, restored?: FormState): void {
  view = 'form'
  ++revision
  show(
    profileForm(existing, ctx, {
      save: (profile, password) =>
        safely(orca.plugin.request('pg.profiles.save', password === undefined ? { profile } : { profile, password })),
      test: (draft, password) =>
        safely(orca.plugin.request('pg.profiles.test', password ? { draft, password } : { draft }, { timeoutMs: REQUEST_TIMEOUT })),
      done: () => { saveDraft(null); void renderList() },
      changed: (state) => saveDraft({ id: existing?.id ?? null, state })
    }, restored)
  )
}

orca.plugin.on('pg.changed', ({ reason }) => {
  // Opening or closing a connection only changes the count; redrawing would collapse the tree.
  if (reason === 'connections') {
    void updateFooter()
    return
  }
  if (view === 'browser') void renderBrowser()
  else if (view === 'connections') void renderList()
})
orca.plugin.on('pg.signin', (event) => signInListeners.get(event.profileId)?.(event.ok, event.message))
async function start(): Promise<void> {
  const current = ++revision
  let draft: { id: string | null; state: FormState } | null = null
  try { draft = await orca.storage.get(DRAFT_KEY) as { id: string | null; state: FormState } | null } catch { /* Storage is optional if unavailable. */ }
  if (current !== revision) return
  if (draft && (draft.id === null || typeof draft.id === 'string') && Array.isArray(draft.state?.values) && Array.isArray(draft.state?.checks)) {
    const data = await load()
    if (current !== revision) return
    if (data) {
      const existing = draft.id === null ? null : data.profiles.find((profile) => profile.id === draft!.id)
      if (existing !== undefined) { renderForm(existing, data.ctx, draft.state); return }
    }
  }
  void renderBrowser()
}
void start()
