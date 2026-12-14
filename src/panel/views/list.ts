// The connection list: one card per saved profile, with test, edit, two-step delete, and the
// Microsoft sign-in flow for browser-based Entra ID profiles.
import type { ConnectionTest, ProfileView, Result } from '../../shared/protocol.ts'
import { button, el, input } from '../dom.ts'
import { describeError, describeTest, target } from '../format.ts'

export type ListActions = {
  import(): void
  add(): void
  edit(profile: ProfileView): void
  remove(id: string): Promise<Result<null>>
  test(id: string, password: string | undefined): Promise<Result<ConnectionTest>>
  signIn(id: string): Promise<Result<{ url: string }>>
  openExternal(url: string): Promise<boolean>
  signOut(): Promise<Result<null>>
}

function badge(text: string, kind = ''): HTMLElement {
  return el('span', { className: `badge ${kind}`, text })
}

function authBadge(profile: ProfileView): HTMLElement {
  if (profile.auth.kind === 'password') return badge(profile.hasPassword ? 'Password saved' : 'Asks for password')
  return badge(profile.auth.source === 'azure-cli' ? 'Entra ID · Azure CLI' : 'Entra ID · Browser', 'accent')
}

/** Cards register here so a finished browser sign-in can update the right one. */
export const signInListeners = new Map<string, (ok: boolean, message?: string) => void>()

function card(profile: ProfileView, actions: ListActions): HTMLElement {
  const status = el('p', { className: 'form-message', attrs: { role: 'status' } })
  const ask = input('password', '', { placeholder: 'Password for this test', maxlength: '1024' })
  const askRow = el('div', { className: 'ask' }, [ask])
  askRow.hidden = true
  const signInRow = el('div', { className: 'actions' })
  signInRow.hidden = true

  const say = (kind: 'ok' | 'error' | 'muted', text: string): void => {
    status.className = `form-message ${kind}`
    status.textContent = text
  }

  const runTest = (): void => {
    const typed = ask.value || undefined
    ask.value = ''
    say('muted', profile.auth.kind === 'entra' ? 'Getting a Microsoft token and connecting…' : 'Connecting…')
    void actions.test(profile.id, typed).then((result) => {
      if (result.ok) {
        askRow.hidden = true
        signInRow.hidden = true
        say('ok', `✓ ${describeTest(result.data)}`)
        return
      }
      say('error', describeError(result.error))
      if (result.error.code === 'password_required' || (result.error.code === 'auth_failed' && profile.auth.kind === 'password')) {
        askRow.hidden = false
        ask.focus()
      }
      if (result.error.code === 'signin_required') offerSignIn()
    })
  }

  // Step 1 asks the worker for Microsoft's URL; step 2 opens it on a second click, because Orca only
  // opens links in response to the person's own click.
  const offerSignIn = (): void => {
    signInRow.hidden = false
    signInRow.replaceChildren(
      button('Sign in with Microsoft', () => {
        say('muted', 'Preparing Microsoft sign-in…')
        void actions.signIn(profile.id).then((result) => {
          if (!result.ok) {
            say('error', describeError(result.error))
            return
          }
          const url = result.data.url
          signInRow.replaceChildren(
            button('Open Microsoft sign-in page', () => {
              void actions.openExternal(url).then((opened) => {
                say('muted', opened ? 'Finish signing in in your browser, then come back here.' : 'The sign-in page was not opened.')
              })
            }, 'btn small primary')
          )
          say('muted', 'Click to open the Microsoft sign-in page in your browser.')
        })
      }, 'btn small primary')
    )
  }

  signInListeners.set(profile.id, (ok, message) => {
    if (ok) {
      signInRow.hidden = true
      say('ok', '✓ Signed in with Microsoft. Testing the connection…')
      runTest()
    } else say('error', message ?? 'Sign-in failed.')
  })

  ask.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') runTest()
  })

  let armed: ReturnType<typeof setTimeout> | undefined
  const del = button('Delete', () => {
    if (armed === undefined) {
      del.textContent = 'Click again to delete'
      del.classList.add('danger')
      armed = setTimeout(() => {
        armed = undefined
        del.textContent = 'Delete'
        del.classList.remove('danger')
      }, 4000)
      return
    }
    clearTimeout(armed)
    void actions.remove(profile.id).then((result) => {
      if (!result.ok) say('error', describeError(result.error))
    })
  }, 'btn small')

  const badges = [
    profile.production ? badge('Production', 'danger') : null,
    profile.readOnly ? badge('Read-only') : null,
    profile.tls.mode === 'disable' ? badge('No TLS', 'danger') : profile.tls.mode === 'verify-ca' ? badge('TLS: CA only', 'warn') : null,
    authBadge(profile)
  ]

  return el('li', { className: `card color-${profile.color}` }, [
    el('div', { className: 'card-head' }, [el('strong', { text: profile.name })]),
    el('p', { className: 'muted small mono', text: target(profile) }),
    el('div', { className: 'badges' }, badges),
    el('div', { className: 'actions' }, [
      button('Test', runTest, 'btn small'),
      button('Edit', () => actions.edit(profile), 'btn small'),
      del
    ]),
    askRow,
    signInRow,
    status
  ])
}

export function connectionList(profiles: ProfileView[], actions: ListActions): HTMLElement {
  signInListeners.clear()
  const usesBrowser = profiles.some((p) => p.auth.kind === 'entra' && p.auth.source === 'browser')
  const signOutNote = el('span', { className: 'muted small' })
  return el('section', { className: 'list' }, [
    el('div', { className: 'list-head' }, [
      el('h2', { text: 'Connections' }),
      el('div', { className: 'actions' }, [button('Import', () => actions.import(), 'btn small'), button('+ Add', () => actions.add(), 'btn small primary')])
    ]),
    profiles.length
      ? el('ul', { className: 'cards' }, profiles.map((p) => card(p, actions)))
      : el('p', { className: 'muted', text: 'No connections yet. Add one to get started.' }),
    usesBrowser
      ? el('div', { className: 'actions' }, [
          button('Sign out of Microsoft', () => {
            void actions.signOut().then((r) => {
              signOutNote.textContent = r.ok ? 'Signed out. Microsoft tokens removed.' : describeError(r.error)
            })
          }, 'btn link'),
          signOutNote
        ])
      : null
  ])
}
