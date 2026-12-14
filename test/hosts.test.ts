import { assert, test } from 'orca/testing'
import { createWslHosts, focusedCandidate, wslPath } from '../src/worker/hosts.ts'

test('discovers active WSL worktrees and opens a file on the matching host', async () => {
  const calls: string[][] = []
  const hosts = createWslHosts({ platform: 'win32', cli: 'orca.exe', runner: async (_exe, args) => {
    calls.push(args)
    if (args[0] === 'environment') return JSON.stringify({ ok: true, result: { environments: [{ id: 'wsl:ubuntu', orcadDeployment: { kind: 'wsl', distro: 'Ubuntu' } }, { id: 'ssh', orcadDeployment: { kind: 'ssh' } }] } })
    if (args[0] === 'worktree') return JSON.stringify({ ok: true, result: { worktrees: [
      { id: 'repo::/home/user/project', displayName: 'main', branch: 'refs/heads/main', path: '/home/user/project', isArchived: false },
      { id: 'old', displayName: 'old', path: '/home/user/old', isArchived: true }
    ] } })
    return JSON.stringify({ ok: true, result: { opened: true } })
  } })
  const [row] = await hosts.list()
  assert.ok(row)
  assert.equal(row.root, '\\\\wsl.localhost\\Ubuntu\\home\\user\\project')
  await hosts.open(row, '.pgstudio/query-1.pgsql')
  assert.deepEqual(calls[2], ['file', 'open', '.pgstudio/query-1.pgsql', '--environment', 'wsl:ubuntu', '--worktree', 'id:repo::/home/user/project', '--json'])
})

test('focus matching refuses ambiguity and WSL paths reject traversal', () => {
  const rows = [{ name: 'main', branch: 'refs/heads/main', root: 'one' }, { name: 'main', branch: 'main', root: 'two' }]
  assert.equal(focusedCandidate(rows, { displayName: 'main', branch: 'main' }), null)
  assert.equal(focusedCandidate([rows[0]!], { displayName: 'main', branch: 'main' })?.root, 'one')
  assert.throws(() => wslPath('Ubuntu', '/home/user/../outside'))
  assert.throws(() => wslPath('Ubuntu\\evil', '/home/user'))
})

test('createQueryFile writes safely through a real UNC workspace when tests run from WSL on Windows', async () => {
  if (process.platform !== 'win32') return
  const { fileURLToPath } = await import('node:url')
  const { dirname, join } = await import('node:path')
  const { mkdtemp, readFile, rm } = await import('node:fs/promises')
  const { createQueryFile } = await import('../src/worker/files.ts')
  const project = dirname(dirname(fileURLToPath(import.meta.url)))
  if (!project.toLowerCase().startsWith('\\\\wsl.localhost\\')) return
  const root = await mkdtemp(join(project, '.unc-test-'))
  try {
    const path = await createQueryFile(root, 'test', 'select 1;\n')
    assert.equal(await readFile(join(root, path), 'utf8'), 'select 1;\n')
  } finally { await rm(root, { recursive: true, force: true }) }
})
