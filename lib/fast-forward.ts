import { ignoring, isExitCode, meansNone } from './errors.shared.ts'

export type Git = (...args: string[]) => Promise<string>

export function otherTransport(url: string): string | undefined {
  const ssh = /^(?:ssh:\/\/)?git@github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/*$/i.exec(
    url.trim(),
  )
  if (ssh) return `https://github.com/${ssh[1]}/${ssh[2]}.git`
  const https = /^https:\/\/(?:[^@/]+@)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/*$/i.exec(
    url.trim(),
  )
  if (https) return `git@github.com:${https[1]}/${https[2]}.git`
  return undefined
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

export async function fetchOrigin(git: Git): Promise<void> {
  try {
    await git('fetch', '--quiet', 'origin')
    return
  } catch (error) {
    const url = await git('remote', 'get-url', 'origin').catch(meansNone)
    const alternative = url && otherTransport(url)
    if (!alternative) throw error
    try {
      await git('fetch', '--quiet', alternative, '+refs/heads/*:refs/remotes/origin/*')
    } catch (second) {
      throw new Error(`${message(error)}\nRetry over ${alternative}: ${message(second)}`, {
        cause: second,
      })
    }
    const head = await git('symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD').catch(
      ignoring(isExitCode(1)),
    )
    if (head) return
    const symref = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(
      await git('ls-remote', '--symref', alternative, 'HEAD'),
    )
    if (symref)
      await git('symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${symref[1]}`)
  }
}

export type Standing = {
  branch: string
  remote: string
  ahead: number
  behind: number
  refused?: string
  diverged?: true
  localMerge?: { head: string; upstream: string; tree: string }
}

export async function defaultRemote(git: Git): Promise<{ remote: string; branch: string }> {
  const remote = await git('symbolic-ref', '--short', 'refs/remotes/origin/HEAD').catch(() => {
    throw new Error('origin has no default branch; run git remote set-head origin --auto')
  })
  return { remote, branch: remote.replace(/^origin\//, '') }
}

export async function standing(git: Git, target?: string, targetLabel?: string): Promise<Standing> {
  const { remote: originDefault, branch } = await defaultRemote(git)
  const remote = target ?? originDefault
  const [ahead = 0, behind = 0] = (
    await git('rev-list', '--left-right', '--count', `HEAD...${remote}`)
  )
    .split(/\s+/)
    .map(Number)
  const result: Standing = { branch, remote, ahead, behind }
  const current = await git('symbolic-ref', '--quiet', '--short', 'HEAD').catch(
    ignoring(isExitCode(1)),
  )
  if (await git('status', '--porcelain', '--untracked-files=no'))
    result.refused = 'The checkout has uncommitted changes'
  else if (current !== branch)
    result.refused = `The checkout is on ${current || 'a detached HEAD'}, not ${branch}`
  else if (ahead && behind) {
    if (
      remote !== originDefault ||
      (await git(
        'config',
        '--local',
        '--bool',
        '--default=false',
        '--get',
        'ultimate.preserveLocal',
      )) !== 'true'
    ) {
      result.refused = `${branch} has diverged from ${targetLabel ?? remote}`
      result.diverged = true
      return result
    }
    const head = await git('rev-parse', 'HEAD')
    const upstream = await git('rev-parse', remote)
    try {
      const tree = await git(
        'merge-tree',
        '--write-tree',
        '--name-only',
        '--no-messages',
        upstream,
        head,
      )
      result.localMerge = { head, upstream, tree }
    } catch (error) {
      if (!isExitCode(1)(error)) throw error
      const files = (error as { stdout: string }).stdout.trim().split('\n').slice(1)
      result.refused = `Local changes conflict with ${remote} in ${files.join(', ')}. Merge by hand, then check again`
    }
  }
  return result
}

export class Refusal extends Error {}

export type FastForward = Standing & {
  before: string
  after: string
  lockfile: boolean
}

export async function fastForward(
  git: Git,
  recordInstallBeforeLockfileChanges?: () => Promise<void>,
  admitAfterFetchBeforeMerge?: (state: Standing) => Promise<string | undefined>,
  resolveTarget?: (
    git: Git,
    originDefault: string,
  ) => Promise<{ ref: string; label?: string } | undefined>,
): Promise<FastForward> {
  const dirtyBeforeFetch = await git('status', '--porcelain', '--untracked-files=no')
  if (dirtyBeforeFetch) throw new Refusal('The checkout has uncommitted changes')
  await fetchOrigin(git)
  const { remote: originDefault, branch } = await defaultRemote(git)
  const current = await git('symbolic-ref', '--quiet', '--short', 'HEAD').catch(
    ignoring(isExitCode(1)),
  )
  if (current !== branch)
    throw new Refusal(`The checkout is on ${current || 'a detached HEAD'}, not ${branch}`)
  const resolved = resolveTarget ? await resolveTarget(git, originDefault) : undefined
  const state = await standing(git, resolved?.ref, resolved?.label)
  if (state.refused) throw new Refusal(state.refused)
  const refused = state.behind ? await admitAfterFetchBeforeMerge?.(state) : undefined
  if (refused) throw new Refusal(refused)
  const before = await git('rev-parse', 'HEAD')
  const merge = state.localMerge
  let target = state.remote
  if (merge) {
    if (
      before !== merge.head ||
      (await git('rev-parse', state.remote)) !== merge.upstream ||
      (await git('branch', '--show-current')) !== branch ||
      (await git('status', '--porcelain', '--untracked-files=no'))
    )
      throw new Refusal('The checkout changed during the update; check again')
    target = await git(
      '-c',
      'user.name=Ultimate',
      '-c',
      'user.email=ultimate@localhost',
      'commit-tree',
      merge.tree,
      '-p',
      before,
      '-p',
      merge.upstream,
      '-m',
      `Merge ${state.remote} into ${branch} preserving local changes`,
    )
  }
  const lockfile =
    !!state.behind && !!(await git('diff', '--name-only', 'HEAD', target, '--', 'pnpm-lock.yaml'))
  if (lockfile) await recordInstallBeforeLockfileChanges?.()
  if (state.behind) await git('merge', '--ff-only', '--quiet', target)
  return { ...state, before, after: await git('rev-parse', 'HEAD'), lockfile }
}
