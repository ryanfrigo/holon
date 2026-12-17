// The road from a branch to production, read from git and the org's own log: what every branch
// holds, what is on the base branch, what is live, and what the remote has. Read-only, apart from mirror().
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, copyFileSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { ALLOW_MARKER, scanAdded } from './secretscan.ts'
import type { Worktree } from './worktree.ts'

export interface Commit { hash: string; at: number; subject: string }
// queued: the merge queue has it. working: a seat holds it, or it changed in the last two hours.
// refused: the queue sent it back and nobody has committed since. stranded: it holds work that is
// not on the base branch and nobody is on it. parked: held on purpose (git's own branch
// description says why). contained: all of it is inside another branch. landed: every change is on
// the base branch already, under other commits.
export type BranchState = 'queued' | 'working' | 'refused' | 'stranded' | 'parked' | 'contained' | 'landed'
export interface PipelineBranch {
  name: string; state: BranchState; why: string
  ahead: number; behind: number; conflict: boolean
  tip: Commit; worktree?: string; seat?: { id: string; label: string }
}
export interface QueueItem { branch: string; label: string; since: number; testing: boolean }
export interface PipelineEvent { ts: string; action: string; commit?: string; branch?: string; ms?: number; text: string }
export interface Pipeline {
  branch: string
  tip: Commit
  live: Commit | null              // null: the org has no deploy command, or nothing was deployed yet
  waiting: Commit[]                // on the base branch, not live; oldest first
  waitingSince: number | null      // when the oldest of them can have landed: not before the last deploy
  remote: { name: string; url: string; behind: number } | null
  queue: QueueItem[]
  deploying: { commit: string; since: number } | null
  branches: PipelineBranch[]
  events: PipelineEvent[]          // merges, deploys and pushes, newest first
}
export interface PipelineInput {
  workspace: string
  branch: string
  deployed?: string                // the last commit the daemon itself deployed
  seats?: { id: string; label: string; worktree?: { branch: string } }[]
  queue?: QueueItem[]
  deploying?: Pipeline['deploying']
  log?: string                     // actions.jsonl
}

const STALE_MS = 2 * 3_600_000

export const revOf = (repo: string, ref: string): string => {
  try { return execFileSync('git', ['-C', repo, 'rev-parse', '--verify', '-q', `${ref}^{commit}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return '' }
}

// The commit that is live. A deploy command can be run by hand too, so the file it keeps itself
// (deploy-queue-last in the repo's git folder) is asked first; the daemon's own memory is second.
export const liveCommit = (repo: string, deployed = ''): string => {
  try {
    const dir = execFileSync('git', ['-C', repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    const kept = readFileSync(join(dir, 'deploy-queue-last'), 'utf8').trim()
    if (kept) return revOf(repo, kept)
  } catch { /* the command keeps no file */ }
  return deployed && revOf(repo, deployed)
}

// Async: fifty branches take some seconds, and the daemon must not freeze for them.
const git = (repo: string, ...args: string[]) => new Promise<{ ok: boolean; code: unknown; out: string }>(resolve =>
  execFile('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 256 << 20 }, (err, out) => resolve({ ok: !err, code: err ? err.code : 0, out: String(out ?? '').trim() })))
const SEP = '\x1f'
const FORMAT = `--format=%H${SEP}%ct${SEP}%s`
const commits = (out: string): Commit[] => out.split('\n').filter(Boolean).map(l => {
  const [hash, at, ...subject] = l.split(SEP)
  return { hash, at: Number(at) * 1000, subject: subject.join(SEP) }
})

// What git says of one branch against one base tip never changes, so it is asked once.
// A command that failed is no answer: a branch must not read "safe to delete" because git was killed.
const known = new Map<string, { fresh: number; behind: number; conflict: boolean; landed: boolean }>()
async function against(repo: string, base: string, tip: string) {
  const key = `${repo}\0${base}\0${tip}`
  const hit = known.get(key)
  if (hit) return hit
  const must = async (...args: string[]) => { const r = await git(repo, ...args); if (!r.ok) throw new Error(`git ${args[0]} failed on ${tip.slice(0, 7)}`); return r.out }
  const fresh = (await must('cherry', base, tip)).split('\n').filter(l => l.startsWith('+')).length
  const behind = Number(await must('rev-list', '--count', `${tip}..${base}`))
  const merge = await git(repo, 'merge-tree', '--write-tree', base, tip)   // 0 clean, 1 conflicts
  if (merge.code !== 0 && merge.code !== 1) throw new Error(`git merge-tree failed on ${tip.slice(0, 7)}`)
  // Landed: a merge would change nothing (a squash, say), or each commit is there under another hash.
  // git cherry does not look at merge commits, so a branch that has one counts only by the first rule.
  const same = merge.ok && merge.out.split('\n')[0] === await must('rev-parse', `${base}^{tree}`)
  const merges = Number(await must('rev-list', '--count', '--merges', `${base}..${tip}`))
  const r = { fresh, behind, conflict: !merge.ok, landed: same || (!fresh && !merges) }
  known.set(key, r)
  if (known.size > 2000) known.delete(known.keys().next().value!)
  return r
}

const str = (v: unknown) => (typeof v === 'string' ? v : '')
const lastLine = (v: unknown) => str(v).trim().split('\n').at(-1) ?? ''
const SHOWN = /"action":"(merged|merge_refused|deploy_\w+|deployed|pushed|push_failed)"/

// Merges, deploys and pushes from the log, newest first.
export function pipelineEvents(log: string): PipelineEvent[] {
  return log.split('\n').filter(l => SHOWN.test(l)).slice(-400).reverse().flatMap(l => {
    try {
      const a = JSON.parse(l) as { ts: string; action: string; target: string | null; args: Record<string, unknown> }
      if (a.action === 'deploy_start') return []
      const g = a.args
      return [{
        ts: a.ts, action: a.action, commit: str(g.commit).slice(0, 7) || undefined,
        branch: str(g.branch) || (a.action.startsWith('merge') && a.target ? `holon/${a.target}` : undefined),   // older merge lines name the seat only
        ms: typeof g.ms === 'number' ? g.ms : (g.ms as { total?: number } | undefined)?.total,
        text: str(g.reason) || (a.action === 'deployed' || a.action === 'deploy_blocked' ? lastLine(g.output) : lastLine(g.output) || str(g.why)),
      }]
    } catch { return [] }
  })
}

export async function pipeline(o: PipelineInput, now = Date.now()): Promise<Pipeline> {
  const repo = o.workspace, base = revOf(repo, o.branch)
  if (!base) throw new Error(`no branch ${o.branch} in ${repo}`)
  const events = pipelineEvents(o.log ?? '')
  const one = async (ref: string) => commits((await git(repo, 'log', '-1', FORMAT, ref)).out)[0]
  const liveHash = liveCommit(repo, o.deployed)
  const remoteName = (await git(repo, 'config', `branch.${o.branch}.remote`)).out
  const remoteTip = remoteName && revOf(repo, `refs/remotes/${remoteName}/${o.branch}`)

  const worktrees = new Map((await git(repo, 'worktree', 'list', '--porcelain')).out.split('\n\n').flatMap(b => {
    const path = /^worktree (.+)$/m.exec(b)?.[1], branch = /^branch refs\/heads\/(.+)$/m.exec(b)?.[1]
    return path && branch ? [[branch, path] as const] : []
  }))
  const refs = (await git(repo, 'for-each-ref', `--format=%(refname:short)${SEP}%(objectname)${SEP}%(committerdate:unix)${SEP}%(contents:subject)`, 'refs/heads', '--no-merged', base)).out
    .split('\n').filter(Boolean).map(l => { const [name, hash, at, ...s] = l.split(SEP); return { name, tip: { hash, at: Number(at) * 1000, subject: s.join(SEP) } } })

  const notes = new Map((await git(repo, 'config', '--get-regexp', '^branch\\..*\\.description$')).out.split('\n').flatMap(l => {
    const m = /^branch\.(.+)\.description (.+)$/.exec(l); return m ? [[m[1], m[2]] as const] : []
  }))
  const read = async ({ name, tip }: (typeof refs)[number]): Promise<PipelineBranch> => {
    // One branch git cannot compare (no common history) must not take the whole view down.
    const cmp = await against(repo, base, tip.hash).catch(() => null)
    const { fresh, behind, conflict, landed } = cmp ?? { fresh: 0, behind: 0, conflict: false, landed: false }
    const seat = o.seats?.find(s => s.worktree?.branch === name)
    const parked = notes.get(name)
    const holders = (await git(repo, 'for-each-ref', '--format=%(refname:short)', `--contains=${tip.hash}`, 'refs/heads')).out.split('\n')
      .filter(h => h && h !== name)
      .filter(h => refs.find(r => r.name === h)?.tip.hash !== tip.hash || h < name)   // two names on one commit: the first one counts
    const last = events.find(e => e.branch === name && e.action.startsWith('merge'))
    const refused = last?.action === 'merge_refused' && Date.parse(last.ts) > tip.at ? last.text : ''
    const queued = o.queue?.find(q => q.branch === name)
    const [state, why]: [BranchState, string] =
      queued ? ['queued', queued.testing ? 'in test now' : 'waits for its turn']
      : landed ? ['landed', `every change is on ${o.branch} already`]
      : parked ? ['parked', parked]
      : refused ? ['refused', refused]
      : seat ? ['working', `${seat.label} holds it`]
      : holders.length ? ['contained', `all of it is in ${holders[0]}`]
      : now - tip.at < STALE_MS ? ['working', 'changed in the last two hours']
      : ['stranded', !cmp ? `git could not compare it with ${o.branch}` : conflict ? 'needs a rebase before it can merge' : 'ready to merge']
    return { name, state, why, ahead: fresh, behind, conflict, tip, worktree: worktrees.get(name), ...(seat ? { seat: { id: seat.id, label: seat.label } } : {}) }
  }
  // A few at a time: each branch is some git processes.
  const branches: PipelineBranch[] = []
  for (let i = 0; i < refs.length; i += 6) branches.push(...await Promise.all(refs.slice(i, i + 6).map(read)))
  const order: BranchState[] = ['queued', 'refused', 'stranded', 'working', 'parked', 'contained', 'landed']
  branches.sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state) || b.tip.at - a.tip.at)

  const waiting = liveHash && liveHash !== base ? commits((await git(repo, 'log', '--reverse', FORMAT, `${liveHash}..${base}`)).out) : []
  const shipped = events.find(e => e.action === 'deployed')
  return {
    branch: o.branch, tip: await one(base), live: liveHash ? await one(liveHash) : null, waiting,
    waitingSince: waiting.length ? Math.max(waiting[0].at, shipped ? Date.parse(shipped.ts) : 0) : null,
    remote: remoteTip ? { name: remoteName, url: (await git(repo, 'config', `remote.${remoteName}.url`)).out, behind: Number((await git(repo, 'rev-list', '--count', `${remoteTip}..${base}`)).out) || 0 } : null,
    queue: o.queue ?? [], deploying: o.deploying ?? null, branches, events: events.slice(0, 40),
  }
}

// Keeps a private GitHub copy of the base branch current. It refuses a repo that is not private (or
// whose visibility it cannot read) and a range that adds something like a credential; it never forces.
export async function mirror(repo: string, remote: string, branch: string, commit: string): Promise<{ ok: boolean; why?: string }> {
  // What git would push to, all of it: a pushurl or a second url sends the code somewhere else too.
  const slug = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/|https:\/\/github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec((await git(repo, 'remote', 'get-url', '--push', '--all', remote)).out)?.[1]
  if (!slug) return { ok: false, why: `remote ${remote} does not push to one GitHub repo and nothing else` }
  const run = (cmd: string, args: string[]) => new Promise<{ ok: boolean; out: string }>(resolve =>
    execFile(cmd, args, { cwd: repo, encoding: 'utf8', timeout: 5 * 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' } },
      (err, out, e) => resolve({ ok: !err, out: `${out}${e}`.trim() })))
  const seen = await run('gh', ['repo', 'view', slug, '--json', 'visibility', '--jq', '.visibility'])
  if (!seen.ok || seen.out !== 'PRIVATE') return { ok: false, why: seen.ok ? `the GitHub repo is ${seen.out.toLowerCase()}, not private` : 'could not read whether the GitHub repo is private' }
  // Every commit, not the two ends: a key added and then removed is still in the history that is pushed.
  // A line that a later commit marked as no secret counts as marked in the commit that added it too.
  const range = [`refs/remotes/${remote}/${branch}`, commit]
  const ends = await git(repo, 'diff', '-U0', ...range), all = await git(repo, 'log', '-p', '-m', '-U0', '--format=', range.join('..'))
  if (!ends.ok || !all.ok) return { ok: false, why: 'the secret scan could not run' }
  const bare = (l: string) => l.slice(1).split(ALLOW_MARKER)[0].replace(/\s*(\/\/|#|\/\*|<!--)?\s*$/, '').trim()
  const marked = new Set(ends.out.split('\n').filter(l => l.startsWith('+') && l.includes(ALLOW_MARKER)).map(bare))
  const { warnings } = scanAdded(all.out.split('\n').map(l => l.startsWith('+') && !l.startsWith('+++') && marked.has(bare(l)) ? '+' : l).join('\n'))
  if (warnings.length) return { ok: false, why: `secret scan: ${[...new Set(warnings.map(w => `${w.file}:${w.line}`))].slice(0, 5).join(', ')}; mark a line that is not a secret with ${ALLOW_MARKER}` }
  const pushed = await run('git', ['push', '--quiet', remote, `${commit}:refs/heads/${branch}`])
  return pushed.ok ? { ok: true } : { ok: false, why: pushed.out.split('\n').at(-1) ?? 'git push failed' }
}

// A checkout of a branch no seat holds, so the merge queue can land it: the one it is already
// checked out in, or a temporary one under `dir`.
export function checkoutOf(base: string, branch: string, dir: string): Worktree & { temporary: boolean } {
  const g = (...a: string[]) => execFileSync('git', ['-C', base, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  // The exact name: "x~1" is a commit, not a branch.
  try { g('show-ref', '--verify', '--quiet', `refs/heads/${branch}`) } catch { throw new Error(`no branch "${branch}"`) }
  g('worktree', 'prune')   // a checkout whose folder was deleted no longer counts
  const baseBranch = g('rev-parse', '--abbrev-ref', 'HEAD')
  if (branch === baseBranch) throw new Error(`${branch} is the base branch`)
  const block = g('worktree', 'list', '--porcelain').split('\n\n').find(b => b.split('\n').includes(`branch refs/heads/${branch}`))
  // A checkout a person made by hand has no node_modules: npm then ran a global tsc, and the branch
  // was refused as "tests failed" in under a second (3 times, 2026-12-11).
  const linkDeps = (path: string) => { if (existsSync(join(base, 'node_modules')) && !existsSync(join(path, 'node_modules'))) symlinkSync(join(base, 'node_modules'), join(path, 'node_modules')) }
  if (block) {
    const path = /^worktree (.+)$/m.exec(block)![1]
    linkDeps(path)
    return { path, branch, base, baseBranch, temporary: false }
  }
  const path = join(dir, `land-${branch.replace(/[^\w.-]+/g, '-')}-${Date.now().toString(36)}`)
  g('worktree', 'add', '-q', path, branch)
  for (const f of readdirSync(base).filter(f => /^\.env/.test(f))) if (!existsSync(join(path, f))) copyFileSync(join(base, f), join(path, f))
  linkDeps(path)
  return { path, branch, base, baseBranch, temporary: true }
}

// Tests may leave files behind; the branch holds the work, so the temporary checkout goes by force.
export function dropCheckout(wt: Worktree) {
  try { execFileSync('git', ['-C', wt.base, 'worktree', 'remove', '--force', wt.path], { stdio: 'ignore' }) } catch { /* the next land prunes it */ }
}
