// The Windows plugin host only lists Windows workspaces. Discover WSL worktrees with Orca's own CLI.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'

export type WslWorkspace = { id: string; name: string; branch: string | null; root: string; environment: string; worktree: string }
export type WslHosts = { list(): Promise<WslWorkspace[]>; open(workspace: WslWorkspace, path: string): Promise<void> }
type Runner = (executable: string, args: string[]) => Promise<string>
const run: Runner = (executable, args) => new Promise((resolve, reject) => {
  execFile(executable, args, { timeout: 15000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => error ? reject(error) : resolve(stdout))
})

export function wslPath(distro: string, path: string): string {
  if (!distro || /[\\/\0]/.test(distro) || !path.startsWith('/') || /[\\\0]/.test(path) || path.split('/').some((part) => part === '..' || part === '.')) throw new Error('Invalid WSL path')
  return `\\\\wsl.localhost\\${distro}${path.replace(/\//g, '\\')}`
}

export function createWslHosts(options: { platform?: NodeJS.Platform; cli?: string; runner?: Runner } = {}): WslHosts {
  const platform = options.platform ?? process.platform
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath ?? join(dirname(process.execPath), 'resources')
  const cli = options.cli ?? join(resources, 'bin', 'orca.exe')
  const runner = options.runner ?? run
  async function call(args: string[]): Promise<any> {
    if (!options.runner && !existsSync(cli)) throw new Error('Orca CLI not found')
    const response = JSON.parse(await runner(cli, [...args, '--json']))
    if (!response.ok) throw new Error(response.error?.message ?? 'Orca CLI failed')
    return response.result
  }
  return {
    async list() {
      if (platform !== 'win32') return []
      const { environments } = await call(['environment', 'list'])
      const lists = await Promise.all(environments.filter((e: any) => e.orcadDeployment?.kind === 'wsl').map(async (env: any) => {
        const { worktrees, truncated } = await call(['worktree', 'list', '--environment', env.id, '--limit', '500'])
        if (truncated) throw new Error('WSL workspace list is incomplete')
        return worktrees.filter((w: any) => !w.isArchived).map((w: any): WslWorkspace => ({
          id: `wsl:${env.id}:${w.id}`, name: w.displayName, branch: w.branch, root: wslPath(env.orcadDeployment.distro, w.path), environment: env.id, worktree: w.id
        }))
      }))
      return lists.flat()
    },
    async open(workspace, path) {
      await call(['file', 'open', path, '--environment', workspace.environment, '--worktree', `id:${workspace.worktree}`])
    }
  }
}

/** Match the same evidence order as Git Toolbox WSL, refusing ambiguous results. */
export function focusedCandidate<T extends { name: string; branch: string | null }>(items: T[], context: { displayName?: string; branch?: string | null } | null): T | null {
  if (!context) return null
  const branch = (b: string | null | undefined): string => (b ?? '').replace(/^refs\/heads\//, '')
  const both = items.filter((w) => w.name === context.displayName && branch(w.branch) === branch(context.branch))
  const names = items.filter((w) => w.name === context.displayName)
  const branches = items.filter((w) => context.branch && branch(w.branch) === branch(context.branch))
  const found = both.length ? both : names.length ? names : branches
  return found.length === 1 ? found[0]! : null
}
