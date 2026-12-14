// Import files and passwords live only in this panel's memory; profiles use the normal worker save path.
import type { ProfileDraft, ProfileView, Result } from '../../shared/protocol.ts'
import { button, el, field } from '../dom.ts'
import { describeError } from '../format.ts'

const MAX_BYTES = 1024 * 1024
const EXAMPLE = { version: 1, connections: [{ name: 'Example', host: 'localhost', port: 5432, database: 'example', user: 'example', password: 'replace-me', tls: { mode: 'verify-full' }, readOnly: false, production: false, color: 'none' }] }
type Entry = { profile: ProfileDraft; password?: string; invalid?: string }

export function parseImport(text: string, keyringOk: boolean): Entry[] {
  if (new TextEncoder().encode(text).length > MAX_BYTES) throw new Error('The file is larger than 1 MiB.')
  let doc: unknown
  try { doc = JSON.parse(text) } catch { throw new Error('Invalid JSON.') }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('Expected a JSON object.')
  const input = doc as Record<string, unknown>
  if (input.version !== 1 || !Array.isArray(input.connections) || input.connections.length === 0 || input.connections.length > 200) throw new Error('Expected version 1 and 1–200 connections.')
  return input.connections.map((item): Entry => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return { profile: {} as ProfileDraft, invalid: 'Expected a connection object.' }
    const p = item as Record<string, unknown>
    const password = p.password
    const invalid = password !== undefined && (typeof password !== 'string' || password.length === 0 || password.length > 1024 || password.includes('\0')) ? 'Password must contain 1–1024 characters and no NUL.' : undefined
    // Construct a new profile with no id and no unknown fields; worker validates every field.
    const profile = {
      name: p.name, host: p.host, port: p.port, database: p.database, user: p.user,
      auth: { kind: 'password', remember: keyringOk && typeof password === 'string' && !invalid },
      tls: p.tls === undefined ? { mode: 'verify-full' } : p.tls,
      readOnly: p.readOnly === undefined ? false : p.readOnly,
      production: p.production === undefined ? false : p.production,
      color: p.color === undefined ? 'none' : p.color
    } as ProfileDraft
    return { profile, ...(typeof password === 'string' ? { password } : {}), ...(invalid ? { invalid } : {}) }
  })
}

export function importView(keyringOk: boolean, actions: { save(profile: ProfileDraft, password?: string): Promise<Result<ProfileView>>; done(): void }): HTMLElement {
  let entries: Entry[] = []
  const textarea = el('textarea', { className: 'input mono', attrs: { rows: '9', spellcheck: 'false', autocomplete: 'off', 'aria-label': 'Import JSON' } })
  const file = el('input', { attrs: { type: 'file', accept: '.json,application/json', 'aria-label': 'Import JSON file' } })
  const preview = el('div')
  const message = el('p', { className: 'form-message', attrs: { role: 'status' } })
  const apply = button('Import connections', () => { void run() }, 'btn primary')
  apply.disabled = true
  const review = (): void => {
    entries = []
    preview.replaceChildren()
    apply.disabled = true
    try {
      entries = parseImport(textarea.value, keyringOk)
      const rows = entries.map((entry, i) => {
        const name = typeof entry.profile.name === 'string' ? entry.profile.name : '(invalid name)'
        const host = typeof entry.profile.host === 'string' ? entry.profile.host : '(invalid host)'
        const state = entry.invalid ?? (entry.password ? (keyringOk ? 'password will be saved in the OS keyring' : 'password will be omitted: no OS keyring') : 'no password')
        return el('li', { text: `${i + 1}. ${name} — ${host} — ${state}` })
      })
      preview.append(el('h3', { text: 'Review before importing' }), el('ol', {}, rows))
      message.textContent = 'Existing names are skipped. No connections are opened.'
      apply.disabled = false
    } catch (error) { message.textContent = error instanceof Error ? error.message : 'Could not read the import.' }
  }
  textarea.addEventListener('input', () => { entries = []; preview.replaceChildren(); apply.disabled = true })
  file.addEventListener('change', () => {
    const selected = file.files?.[0]
    if (!selected) return
    if (selected.size > MAX_BYTES) { message.textContent = 'The file is larger than 1 MiB.'; file.value = ''; return }
    void selected.text().then((text) => { textarea.value = text; review() }, () => { message.textContent = 'Could not read the file.' }).finally(() => { file.value = '' })
  })
  const run = async (): Promise<void> => {
    apply.disabled = true
    reviewButton.disabled = true
    template.disabled = true
    file.disabled = true
    textarea.disabled = true
    cancel.disabled = true
    const results = el('ol')
    preview.replaceChildren(el('h3', { text: 'Import results' }), results)
    textarea.value = ''
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!
      let status: string
      if (entry.invalid) status = `Not imported: ${entry.invalid}`
      else {
        try {
          const result = await actions.save(entry.profile, keyringOk ? entry.password : undefined)
          status = result.ok ? (entry.password && !keyringOk ? 'Imported without password: no OS keyring.' : 'Imported.') : result.error.code === 'duplicate_name' ? 'Skipped: name already exists.' : `Save failed: ${describeError(result.error)} Check the connection list before retrying.`
        } catch { status = 'Not imported: the plugin worker did not answer.' }
      }
      // Do not echo input or a password in the result.
      results.append(el('li', { text: `Connection ${i + 1}: ${status}` }))
      delete entry.password
    }
    entries = []
    message.textContent = 'Finished. Delete any import file containing passwords when it is no longer needed.'
    cancel.disabled = false
    cancel.textContent = 'Done'
  }
  const reviewButton = button('Review', review)
  const template = button('Use template', () => { textarea.value = JSON.stringify(EXAMPLE, null, 2); entries = []; preview.replaceChildren(); apply.disabled = true })
  const cancel = button('Cancel', () => { textarea.value = ''; entries = []; actions.done() })
  return el('section', { className: 'form' }, [
    el('h2', { text: 'Import connections' }),
    el('p', { className: 'warn', text: 'Import files contain plaintext passwords. Keep them private and delete them when no longer needed.' }),
    field('Choose JSON file', file), field('Or paste JSON', textarea),
    el('div', { className: 'actions' }, [template, reviewButton, apply, cancel]), preview, message
  ])
}
