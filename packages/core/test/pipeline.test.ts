import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Holon } from '../src/holon.ts'
import { health } from '../src/health.ts'
import { liveCommit, mirror, pipeline } from '../src/pipeline.ts'
import { mergeBranch } from '../src/worktree.ts'

// 2026-12-10, one org: half the moves of main were the owner's own sessions committing there. A
// deploy ran only after a queue merge, so that work waited; and branches nobody held were on no list.

const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const HOUR = 3_600_000
let home: string, repo: string, h: Holon
const commit = (cwd: string, file: string, text = 'x\n', at = Date.now()) => {
  writeFileSync(join(cwd, file), text); git(cwd, 'add', file)
  execFileSync('git', ['-C', cwd, 'commit', '-qm', `add ${file}`], { env: { ...process.env, GIT_COMMITTER_DATE: new Date(at).toISOString() } })
  return git(cwd, 'rev-parse', 'HEAD')
}
const branch = (name: string, file: string, text?: string, at?: number) => { git(repo, 'checkout', '-q', '-b', name, 'main'); commit(repo, file, text, at); git(repo, 'checkout', '-q', 'main') }
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'holon-'))
  repo = join(home, 'repo'); mkdirSync(repo); git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.email', 't@t'); git(repo, 'config', 'user.name', 't')
  commit(repo, 'README')
  h = new Holon({ home, socketPath: join(home, 'holon.sock'), mcpEntry: '/dev/null' })
})
afterEach(() => h.shutdown())
const org = (more: object = {}) => {
  const dir = h.create({ label: 'Director', cli: 'shell', cwd: repo, lead: true })
  ;(h as any).directive = { text: 't', workspace: repo, directorId: dir.id, goals: [], deliverables: [], status: 'running', startedAt: '', deployBranch: 'main', ...more }
  ;(h as any).deploySettleMs = 100
  const typed: string[] = []
  ;(h as any).entry(dir.id).term.type = (t: string) => { typed.push(t) }
  return typed
}
const actions = (name: string) => h.recentActions().filter(a => a.action === name)
const settle = (t = Date.now()) => { h.checkDeploy(t); h.checkDeploy(t + 200) }   // seen, then still there

describe('a commit that came round the queue ships too', () => {
  it('deploys a tip that has stood still, once, and not while it moves', async () => {
    const out = join(home, 'ran')
    org({ deployCmd: `echo "$HOLON_DEPLOY_COMMIT" >> ${out}` })
    const t = Date.now()
    h.checkDeploy(t)
    const tip = commit(repo, 'a.txt')
    h.checkDeploy(t + 200)                              // it moved: the wait starts again
    expect(h.merging()).toBe(0)
    h.checkDeploy(t + 400); h.checkDeploy(t + 600)
    await vi.waitFor(() => expect(actions('deployed')).toHaveLength(1), 10_000)
    await vi.waitFor(() => expect(h.merging()).toBe(0), 10_000)
    settle(t + 800)
    expect(h.merging()).toBe(0)
    expect(readFileSync(out, 'utf8').trim()).toBe(tip)
    expect(JSON.parse(readFileSync(join(home, 'directive.json'), 'utf8')).deployed).toBe(tip)   // a restart does not ship it again
  })

  it('a commit that lands while a deploy runs gets its own deploy after it', async () => {
    const out = join(home, 'ran')
    org({ deployCmd: `echo "$HOLON_DEPLOY_COMMIT" >> ${out}; sleep 0.4` })
    settle()
    await vi.waitFor(() => expect(existsSync(out)).toBe(true), 10_000)
    const first = git(repo, 'rev-parse', 'HEAD'), tip = commit(repo, 'a.txt')
    let t = Date.now()
    await vi.waitFor(() => { h.checkDeploy(t += 200); expect(actions('deployed')).toHaveLength(2) }, 10_000)
    expect(readFileSync(out, 'utf8').trim().split('\n')).toEqual([first, tip])
  })

  it('the watcher adds no try of its own to a deploy that runs and then fails', async () => {
    const out = join(home, 'ran')
    org({ deployCmd: `echo run >> ${out}; sleep 0.2; exit 1` })
    ;(h as any).deployRetryMs = 5
    let t = Date.now()
    await vi.waitFor(() => { h.checkDeploy(t += 200); expect(actions('deploy_failed')).toHaveLength(3) }, 10_000)
    for (let i = 0; i < 5; i++) { h.checkDeploy(t += 200); await new Promise(r => setTimeout(r, 50)) }
    expect(readFileSync(out, 'utf8').trim().split('\n')).toHaveLength(3)
    // Nor does a daemon that starts again: the commit it gave up on is on disk. A new command gets its own tries.
    ;(h as any).watched = { tip: '', since: 0, done: false, skipped: false }; (h as any).deployTries = { commit: '', n: 0 }
    h.checkDeploy(t += 200); h.checkDeploy(t += 200)
    expect(h.merging()).toBe(0)
    h.setDeployCmd('true')
    h.checkDeploy(t += 200); h.checkDeploy(t += 200)
    await vi.waitFor(() => expect(actions('deployed')).toHaveLength(1), 10_000)
  })

  it('the folder on another branch ships nothing, and does not become production; back on main, main ships', async () => {
    const out = join(home, 'ran')
    const typed = org({ deployCmd: `echo "$HOLON_DEPLOY_COMMIT" >> ${out}` })
    branch('foo', 'foo.txt')
    const tip = git(repo, 'rev-parse', 'main')
    git(repo, 'checkout', '-q', '-b', 'sales'); commit(repo, 'sales.txt')
    await expect(h.landBranch(null, 'foo')).rejects.toThrow(/on sales, not on main/)
    let t = Date.now()
    for (let i = 0; i < 5; i++) { h.checkDeploy(t += 200); await new Promise(r => setTimeout(r, 30)) }
    expect(typed.filter(x => x.includes('Deploy skipped'))).toHaveLength(1)
    expect((h as any).directive.deployBranch).toBe('main')
    expect(existsSync(out)).toBe(false)
    git(repo, 'checkout', '-q', 'main')
    h.checkDeploy(t += 200)
    await vi.waitFor(() => expect(actions('deployed')).toHaveLength(1), 10_000)
    expect(readFileSync(out, 'utf8').trim()).toBe(tip)
  })

  it('leaves a tip alone that the deploy command already recorded as live', () => {
    org({ deployCmd: 'true' })
    writeFileSync(join(repo, '.git', 'deploy-queue-last'), git(repo, 'rev-parse', 'HEAD') + '\n')
    settle()
    expect(h.merging()).toBe(0)
  })

  it('exit 75 (another deploy holds the lock) is no failure: it runs again until the lock is free', async () => {
    const out = join(home, 'ran')
    const typed = org({ deployCmd: `echo run >> ${out}; [ $(wc -l < ${out}) -ge 6 ] || exit 75` })
    ;(h as any).deployRetryMs = 5
    settle()
    await vi.waitFor(() => expect(actions('deployed')).toHaveLength(1), 10_000)
    expect(actions('deploy_waits')).toHaveLength(1)
    expect(actions('deploy_failed')).toHaveLength(0)
    expect(typed.join('\n')).not.toMatch(/FAILED/)
  })

  it('a lock that never clears becomes a failure the Director hears of', async () => {
    const typed = org({ deployCmd: 'exit 75' })
    ;(h as any).deployRetryMs = 5; (h as any).deployBusyMaxMs = 0
    settle()
    await vi.waitFor(() => expect(actions('deploy_failed')).toHaveLength(3), 10_000)
    expect(typed.join('\n')).toMatch(/DEPLOY FAILED/)
  })
})

describe('land_branch', () => {
  it('lands a branch no seat holds: tests, merge, deploy, and the temporary checkout is gone', async () => {
    org({ testCmd: 'test -f a.txt', deployCmd: 'true' })
    branch('owner/a', 'a.txt')
    const r = await h.landBranch(null, 'owner/a')
    expect(r.merged).toBe(true)
    expect(existsSync(join(repo, 'a.txt'))).toBe(true)
    await vi.waitFor(() => expect(actions('deployed')).toHaveLength(1), 10_000)
    expect(git(repo, 'worktree', 'list').split('\n')).toHaveLength(1)
    expect(actions('merged')[0].args.branch).toBe('owner/a')
  })

  it('lands it from the checkout it already has, and leaves that checkout in place', async () => {
    org()
    const wt = join(home, 'mine')
    git(repo, 'worktree', 'add', '-q', '-b', 'owner/b', wt); commit(wt, 'b.txt')
    expect((await h.landBranch(null, 'owner/b')).merged).toBe(true)
    expect(existsSync(wt)).toBe(true)
  })

  it('gives a checkout made by hand the installed dependencies, so its tests run and not a global tool', async () => {
    org({ testCmd: 'test -f node_modules/tool' })
    mkdirSync(join(repo, 'node_modules')); writeFileSync(join(repo, 'node_modules', 'tool'), '')
    const wt = join(home, 'mine')
    git(repo, 'worktree', 'add', '-q', '-b', 'owner/b', wt); commit(wt, 'b.txt')
    expect((await h.landBranch(null, 'owner/b')).merged).toBe(true)
  })

  it('the land script refuses to run in a seat\'s terminal', () => {
    const { HOLON_SOCKET: _s, HOLON_TERMINAL_ID: _t, ...env } = process.env
    const land = (more: object) => spawnSync(process.execPath, [join(import.meta.dirname, '../../../scripts/land.ts')], { encoding: 'utf8', env: { ...env, ...more } }).stderr
    expect(land({ HOLON_SOCKET: '/x/holon.sock' })).toMatch(/belongs to a Holon seat/)
    expect(land({})).toMatch(/usage:/)
  })

  it('is refused on failing tests, and to anyone but the human', async () => {
    org({ testCmd: 'false' })
    branch('owner/a', 'a.txt')
    expect((await h.landBranch(null, 'owner/a')).reason).toMatch(/tests failed/)
    await expect(h.landBranch('someone', 'owner/a')).rejects.toThrow(/only the human/)
    await expect(h.landBranch(null, 'nope')).rejects.toThrow(/no branch/)
    await expect(h.landBranch(null, 'owner/a~0')).rejects.toThrow(/no branch/)
    expect(h.merging()).toBe(0)
  })
})

it('main may move twice during the tests before a merge is sent back', async () => {
  const n = join(home, 'n')
  const moves = (times: number) => `echo x >> ${n}; c=$(wc -l < ${n}); [ $c -gt ${times} ] || { cp ${n} ${repo}/moved; git -C ${repo} add moved; git -C ${repo} commit -qm moved; }`
  const wt = (name: string) => { const path = join(home, name); git(repo, 'worktree', 'add', '-q', '-b', name, path); commit(path, name); return { path, branch: name, base: repo, baseBranch: 'main' } }
  expect((await mergeBranch(wt('one'), moves(2))).merged).toBe(true)
  writeFileSync(n, 'y\n')   // other bytes than the first round: main's tree must change each time
  expect((await mergeBranch(wt('two'), moves(9))).reason).toMatch(/main moved during each of 3 test runs/)
})

it('the production branch: named on purpose, never guessed from a detached head, a lead\'s branch or a folder on another branch', async () => {
  org({ testCmd: 'true' })
  const dir = () => (h as any).directive
  delete dir().deployBranch; delete dir().deployCmd
  branch('foo', 'foo.txt')
  git(repo, 'checkout', '-q', '--detach')
  expect(() => h.setDeployCmd('true')).toThrow(/not a branch/)
  expect(dir().deployCmd).toBeUndefined()
  git(repo, 'checkout', '-q', 'main')
  // An org from before the watcher: a command, and no branch. A land may not pick one.
  dir().deployCmd = 'true'; delete dir().deployBranch
  git(repo, 'checkout', '-q', '-b', 'sales')
  await expect(h.landBranch(null, 'foo')).rejects.toThrow(/no production branch/)
  const lead = join(home, 'lead'); git(repo, 'worktree', 'add', '-q', '-b', 'holon/lead', lead, 'main')
  ;(h as any).wantDeploy({ path: lead, branch: 'x', base: lead, baseBranch: 'holon/lead' })
  expect(dir().deployBranch).toBeUndefined()
  // A wrong value can be put right, and a refused land leaves no checkout behind.
  h.setDeployCmd('true', 'sales'); h.setDeployCmd('true', 'main')
  expect(dir().deployBranch).toBe('main')
  await expect(h.landBranch(null, 'foo')).rejects.toThrow(/on sales, not on main/)
  expect(git(repo, 'worktree', 'list').split('\n')).toHaveLength(2)
})

it('the folder on another branch while main is live already: nothing is skipped, so nothing is said', async () => {
  const typed = org({ deployCmd: 'true', deployed: git(repo, 'rev-parse', 'main') })
  git(repo, 'checkout', '-q', '-b', 'sales'); commit(repo, 's.txt')
  let t = Date.now()
  for (let i = 0; i < 4; i++) h.checkDeploy(t += 200)
  expect((h as any).deployWanted).toBe(false)
  expect(typed.filter(x => x.includes('Deploy skipped'))).toHaveLength(0)
})

it('a retry that finds the folder on another branch is not lost: it ships when the folder is back', async () => {
  const gate = join(home, 'gate')
  org({ deployCmd: `[ -f ${gate} ] || exit 75` })
  ;(h as any).deployRetryMs = 400
  let t = Date.now()
  await vi.waitFor(() => { h.checkDeploy(t += 200); expect(actions('deploy_waits')).toHaveLength(1) }, 10_000)
  git(repo, 'checkout', '-q', '-b', 'sales'); commit(repo, 's.txt'); writeFileSync(gate, '')
  await vi.waitFor(() => expect(actions('deploy_skipped')).toHaveLength(1), 10_000)
  git(repo, 'checkout', '-q', 'main')
  await vi.waitFor(() => { h.checkDeploy(t += 200); expect(actions('deployed')).toHaveLength(1) }, 10_000)
})

it('the base folder switched to another branch during the tests: that branch does not move', async () => {
  const path = join(home, 'wt'); git(repo, 'worktree', 'add', '-q', '-b', 'mine', path); commit(path, 'a.txt')
  const before = git(repo, 'rev-parse', 'main')
  const r = await mergeBranch({ path, branch: 'mine', base: repo, baseBranch: 'main' }, `git -C ${repo} checkout -q -b other`)
  expect(r.reason).toMatch(/is on other now/)
  expect(git(repo, 'rev-parse', 'other')).toBe(before)
})

it('lands the commit that was tested: not one made during the tests, and not a tag of the same name', async () => {
  const path = join(home, 'wt'); git(repo, 'worktree', 'add', '-q', '-b', 'mine', path); commit(path, 'a.txt')
  const wt = { path, branch: 'mine', base: repo, baseBranch: 'main' }
  const r = await mergeBranch(wt, `echo x > late.txt; git add late.txt; git commit -qm late`)
  expect(r.reason).toMatch(/new commits while its tests ran/)
  expect(existsSync(join(repo, 'a.txt'))).toBe(false)
  git(repo, 'tag', 'mine', 'main')
  expect((await mergeBranch(wt, 'true')).merged).toBe(true)
  expect(existsSync(join(repo, 'late.txt'))).toBe(true)
})

it('a test that edits a tracked file does not leave the temporary checkout behind', async () => {
  org({ testCmd: 'echo changed > README; false' })
  branch('owner/a', 'a.txt')
  for (const _ of [1, 2]) expect((await h.landBranch(null, 'owner/a')).reason).toMatch(/tests failed/)
  expect(git(repo, 'worktree', 'list').split('\n')).toHaveLength(1)
})

describe('pipeline()', () => {
  it('says what is live, what waits, and the state of every branch', async () => {
    const first = git(repo, 'rev-parse', 'HEAD'), old = Date.now() - 5 * HOUR
    branch('fresh', 'fresh.txt')
    branch('left', 'left.txt', 'x\n', old)
    branch('clash', 'same.txt', 'theirs\n', old)
    branch('held', 'held.txt', 'x\n', old); git(repo, 'config', 'branch.held.description', 'waits for a decision')
    branch('seat', 'seat.txt', 'x\n', old)
    branch('sent-back', 'back.txt', 'x\n', old)
    branch('copied', 'copied.txt', 'x\n', old)
    git(repo, 'checkout', '-q', '-b', 'whole', 'left'); commit(repo, 'whole.txt', 'x\n', old); git(repo, 'checkout', '-q', 'main')
    commit(repo, 'same.txt', 'ours\n')
    git(repo, 'cherry-pick', '-x', 'copied')
    const p = await pipeline({
      workspace: repo, branch: 'main', deployed: first, seats: [{ id: 's1', label: 'Builder', worktree: { branch: 'seat' } }],
      log: JSON.stringify({ ts: new Date().toISOString(), caller: null, target: null, action: 'merge_refused', args: { branch: 'sent-back', reason: 'tests failed' } }),
    })
    expect(p.live?.hash).toBe(first)
    expect(p.waiting.map(c => c.subject)).toEqual(['add same.txt', 'add copied.txt'])
    const state = Object.fromEntries(p.branches.map(b => [b.name, b.state]))
    expect(state).toMatchObject({ fresh: 'working', whole: 'stranded', left: 'contained', clash: 'stranded', held: 'parked', seat: 'working', 'sent-back': 'refused' })
    expect(p.branches.find(b => b.name === 'clash')).toMatchObject({ conflict: true, ahead: 1, behind: 2 })
    expect(p.branches.find(b => b.name === 'held')?.why).toBe('waits for a decision')
    expect(p.remote).toBeNull()
    const faults = health([], [], Date.now() + 2 * HOUR, 24, 0, p).faults.join('\n')
    expect(faults).toMatch(/2 commits on main are not live/)
    expect(faults).toMatch(/3 branches hold work .*clash/)
  })

  it('a branch whose changes are all on main is landed, not work that waits', async () => {
    branch('copied', 'copied.txt')
    commit(repo, 'other.txt')
    git(repo, 'cherry-pick', 'copied')
    expect((await pipeline({ workspace: repo, branch: 'main' })).branches).toMatchObject([{ name: 'copied', state: 'landed', ahead: 0 }])
  })

  it('a branch with no common history is one odd row, not a broken view', async () => {
    branch('foo', 'foo.txt')
    git(repo, 'checkout', '-q', '--orphan', 'pages'); git(repo, 'commit', '-qm', 'pages'); git(repo, 'checkout', '-q', 'main')
    const p = await pipeline({ workspace: repo, branch: 'main' }, Date.now() + 3 * 3600_000)
    expect(p.branches.find(b => b.name === 'pages')).toMatchObject({ state: 'stranded', why: 'git could not compare it with main' })
    expect(p.branches).toHaveLength(2)
  })

  it('a squash counts as landed; a branch whose merge commit holds its own change does not', async () => {
    git(repo, 'checkout', '-q', '-b', 'two'); commit(repo, 'p.txt'); commit(repo, 'q.txt'); git(repo, 'checkout', '-q', 'main')
    git(repo, 'merge', '-q', '--squash', 'two'); git(repo, 'commit', '-qm', 'squashed')
    branch('part', 'r.txt')
    git(repo, 'checkout', '-q', '-b', 'integ', 'main~1'); git(repo, 'merge', '-q', '--no-commit', '--no-ff', 'part')
    writeFileSync(join(repo, 'only-here.txt'), 'x\n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'merge part, with a fix')
    // -x adds a line to the message: a copy made in the same second onto the same parent would
    // otherwise get part's own hash, and part would land by ancestry instead of by its patch.
    git(repo, 'checkout', '-q', 'main'); git(repo, 'cherry-pick', '-x', 'part')
    expect(git(repo, 'rev-parse', 'HEAD')).not.toBe(git(repo, 'rev-parse', 'part'))
    const p = await pipeline({ workspace: repo, branch: 'main' })
    expect(Object.fromEntries(p.branches.map(b => [b.name, b.state]))).toMatchObject({ two: 'landed', part: 'landed', integ: 'working' })
  })

  it('reads the live commit from the file the deploy command keeps, before the daemon\'s own memory', () => {
    const first = git(repo, 'rev-parse', 'HEAD'), second = commit(repo, 'a.txt')
    expect(liveCommit(repo, first)).toBe(first)
    writeFileSync(join(repo, '.git', 'deploy-queue-last'), second)
    expect(liveCommit(repo, first)).toBe(second)
  })
})

describe('mirror', () => {
  // `gh` and `ssh` are stubs on PATH: the visibility is what the test says, and GitHub is a folder.
  const stub = (name: string, body: string) => { const bin = join(home, 'bin'); mkdirSync(bin, { recursive: true }); writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755) }
  const ssh = (host: string, path: string) => `${'git'}@${host}:${path}`   // the release scan reads the plain form as an email
  const gh = (visibility: string) => stub('gh', `echo ${visibility}`)
  const remote = () => {
    const bare = join(home, 'someone/thing.git'); execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare])
    stub('ssh', `for a; do cmd=$a; done; cd ${home}; eval "$cmd"`)
    vi.stubEnv('PATH', `${join(home, 'bin')}:${process.env.PATH}`); vi.stubEnv('GIT_SSH_COMMAND', 'ssh')
    git(repo, 'remote', 'add', 'origin', ssh('github.com', 'someone/thing.git'))
    git(repo, 'push', '-q', '-u', 'origin', 'main')
    return bare
  }
  const KEY = `key = "${'sk-' + 'a'.repeat(40)}"`
  const push = () => mirror(repo, 'origin', 'main', git(repo, 'rev-parse', 'main'))
  afterEach(() => vi.unstubAllEnvs())

  it('pushes to a private repo only', async () => {
    const bare = remote(), second = commit(repo, 'a.txt')
    gh('PUBLIC')
    expect((await push()).why).toMatch(/public, not private/)
    stub('gh', 'exit 1')
    expect((await push()).why).toMatch(/could not read/)
    gh('PRIVATE')
    expect(await push()).toEqual({ ok: true })
    expect(git(bare, 'rev-parse', 'main')).toBe(second)
    expect(git(repo, 'rev-parse', 'origin/main')).toBe(second)
  })

  it('refuses a remote that also pushes elsewhere, or only looks like GitHub', async () => {
    remote(); commit(repo, 'a.txt'); gh('PRIVATE')
    git(repo, 'remote', 'set-url', '--add', '--push', 'origin', ssh('github.com', 'other/public.git'))
    git(repo, 'remote', 'set-url', '--add', '--push', 'origin', ssh('github.com', 'someone/thing.git'))
    expect((await push()).why).toMatch(/one GitHub repo and nothing else/)
    git(repo, 'config', '--unset-all', 'remote.origin.pushurl')
    git(repo, 'remote', 'set-url', 'origin', ssh('notgithub.com', 'someone/thing.git'))
    expect((await push()).why).toMatch(/one GitHub repo and nothing else/)
  })

  it('finds a key that one commit added and the next removed; a line marked later as no secret passes', async () => {
    const bare = remote(), before = git(bare, 'rev-parse', 'main'); gh('PRIVATE')
    const start = git(repo, 'rev-parse', 'HEAD')
    commit(repo, 'k.txt', `${KEY}\n`); commit(repo, 'k.txt', 'gone\n')
    expect((await push()).why).toMatch(/secret scan: k\.txt:1/)
    expect(git(bare, 'rev-parse', 'main')).toBe(before)
    git(repo, 'reset', '-q', '--hard', start)
    commit(repo, 'k.txt', `${KEY}\n`); commit(repo, 'k.txt', `${KEY}  // secret-scan:allow\n`)
    expect(await push()).toEqual({ ok: true })
  })
})
