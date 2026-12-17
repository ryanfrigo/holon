import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Holon } from '../src/holon.ts'

// 2026-12-10, one org: a merge was not production. 24 commits waited 2.5 days for "one deploy" by
// hand. The queue now runs the org's deploy command after a merge lands.

let home: string
let h: Holon
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'holon-'))
  h = new Holon({ home, socketPath: join(home, 'holon.sock'), mcpEntry: '/dev/null' })
})
afterEach(() => h.shutdown())

const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8' })

const org = (deployCmd?: string) => {
  const repo = join(home, 'repo')
  mkdirSync(repo); git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.email', 't@t'); git(repo, 'config', 'user.name', 't')
  writeFileSync(join(repo, 'README'), 'x\n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'init')
  const dir = h.create({ label: 'Director', cli: 'shell', cwd: repo, lead: true })
  ;(h as any).directive = { text: 't', workspace: repo, directorId: dir.id, goals: ['g1'], deliverables: [], status: 'running', startedAt: '', shape: 'hierarchy', template: 'departments', ...(deployCmd ? { deployCmd } : {}) }
  ;(h as any).openKb(repo)
  ;(h as any).clearStartup = async () => {}
  h.setSettings({ departments: [], codexGate: [] })
  const eng = h.spawn(dir.id, { label: 'Eng', cli: 'claude', cwd: repo, lead: true, grade: 2, why: 'G1: test' })
  const builder = (file: string) => {
    const b = h.spawn(eng.id, { label: `Builder ${file}`, cli: 'claude', cwd: repo, grade: 2, worktree: true, why: 'G1: test' })
    writeFileSync(join(b.cwd, file), 'x\n'); git(b.cwd, 'add', '.'); git(b.cwd, 'commit', '-qm', file)
    return b
  }
  const typed: string[] = []   // what Holon types to the Director
  ;(h as any).entry(dir.id).term.type = (t: string) => { typed.push(t) }
  return { repo, dir, eng, builder, typed }
}
const actions = (name: string) => h.recentActions().filter(a => a.action === name)

describe('deploy after merge (directive.deployCmd)', () => {
  it('runs the deploy command once after a merge, in the workspace, with the commit it ships', async () => {
    const out = join(mkdtempSync(join(tmpdir(), 'deploy-')), 'ran')
    const { repo, eng, builder } = org(`echo "$HOLON_DEPLOY_COMMIT $(pwd -P)" >> ${out}`)
    const b = builder('a.txt')
    expect((await h.mergeReport(eng.id, b.id)).merged).toBe(true)
    await vi.waitFor(() => expect(actions('deployed')).toHaveLength(1))
    const [commit, cwd] = readFileSync(out, 'utf8').trim().split(' ')
    expect(commit).toBe(git(repo, 'rev-parse', 'HEAD').trim())
    expect(cwd).toBe(execFileSync('pwd', ['-P'], { cwd: repo, encoding: 'utf8' }).trim())
    expect(h.merging()).toBe(0)
  })

  it('two merges queued together ship in one deploy, at the last commit', async () => {
    const out = join(mkdtempSync(join(tmpdir(), 'deploy-')), 'ran')
    const { repo, eng, builder } = org(`echo "$HOLON_DEPLOY_COMMIT" >> ${out}`)
    const [b1, b2] = [builder('a.txt'), builder('b.txt')]
    const [r1, r2] = await Promise.all([h.mergeReport(eng.id, b1.id), h.mergeReport(eng.id, b2.id)])
    expect(r1.merged && r2.merged).toBe(true)
    await vi.waitFor(() => expect(actions('deployed')).toHaveLength(1))
    await vi.waitFor(() => expect(h.merging()).toBe(0))
    expect(readFileSync(out, 'utf8').trim().split('\n')).toEqual([git(repo, 'rev-parse', 'HEAD').trim()])
  })

  it('a failed deploy is logged with its output and no merge is undone', async () => {
    const { repo, eng, builder } = org('echo smoke check failed; exit 3')
    const b = builder('a.txt')
    expect((await h.mergeReport(eng.id, b.id)).merged).toBe(true)
    await vi.waitFor(() => expect(actions('deploy_failed')).toHaveLength(1))
    expect(String(actions('deploy_failed')[0].args.output)).toContain('smoke check failed')
    expect(String(actions('deploy_failed')[0].args.why)).toContain('code 3')
    expect(existsSync(join(repo, 'a.txt'))).toBe(true)
  })

  it('a failed deploy runs again after a wait, and stops when it passes', async () => {
    const out = join(mkdtempSync(join(tmpdir(), 'deploy-')), 'ran')
    const { repo, eng, builder, typed } = org(`echo run >> ${out}; [ $(wc -l < ${out}) -ge 2 ] || { echo api timeout; exit 1; }`)
    ;(h as any).deployRetryMs = 5
    expect((await h.mergeReport(eng.id, builder('a.txt').id)).merged).toBe(true)
    await vi.waitFor(() => expect(actions('deployed')).toHaveLength(1))
    await vi.waitFor(() => expect(h.merging()).toBe(0))
    expect(actions('deploy_failed')).toHaveLength(1)
    expect(actions('deploy_failed')[0].args).toMatchObject({ try: 1, retry: true })
    expect(typed.find(t => t.includes('DEPLOY FAILED'))).toMatch(/try 1 of 3\. Holon runs it again/)
    expect(actions('deployed')[0].args.commit).toBe(git(repo, 'rev-parse', '--short=7', 'HEAD').trim())
    await new Promise(r => setTimeout(r, 50))
    expect(readFileSync(out, 'utf8').trim().split('\n')).toHaveLength(2)   // a deploy that passed is not run again
  })

  it('a deploy that keeps failing is run 3 times for one commit, then left; exit 2 is never run again by the timer', async () => {
    const out = join(mkdtempSync(join(tmpdir(), 'deploy-')), 'ran')
    const { eng, builder, typed } = org(`echo run >> ${out}; exit 1`)
    ;(h as any).deployRetryMs = 5
    expect((await h.mergeReport(eng.id, builder('a.txt').id)).merged).toBe(true)
    await vi.waitFor(() => expect(actions('deploy_failed')).toHaveLength(3))
    await new Promise(r => setTimeout(r, 50))
    expect(readFileSync(out, 'utf8').trim().split('\n')).toHaveLength(3)
    expect(actions('deploy_failed').map(a => a.args.retry)).toEqual([true, true, false])
    expect(typed.filter(t => t.includes('DEPLOY FAILED')).at(-1)).toMatch(/try 3 of 3\. Holon does not run it again/)
    h.setDeployCmd(`echo run >> ${out}; exit 2`)
    expect((await h.mergeReport(eng.id, builder('b.txt').id)).merged).toBe(true)
    await vi.waitFor(() => expect(actions('deploy_blocked')).toHaveLength(1))
    await new Promise(r => setTimeout(r, 50))
    expect(readFileSync(out, 'utf8').trim().split('\n')).toHaveLength(4)
  })

  it('a newer merge replaces a retry that waits: the old timer adds no run to the new commit', async () => {
    const out = join(mkdtempSync(join(tmpdir(), 'deploy-')), 'ran')
    const { repo, eng, builder } = org(`echo "$HOLON_DEPLOY_COMMIT" >> ${out}; exit 1`)
    ;(h as any).deployRetryMs = 2000
    expect((await h.mergeReport(eng.id, builder('a.txt').id)).merged).toBe(true)
    await vi.waitFor(() => expect(actions('deploy_failed')).toHaveLength(1))
    const [first, t0] = [git(repo, 'rev-parse', 'HEAD').trim(), Date.now()]
    ;(h as any).deployRetryMs = 5
    expect((await h.mergeReport(eng.id, builder('b.txt').id)).merged).toBe(true)   // lands while the first commit's retry waits
    const second = git(repo, 'rev-parse', 'HEAD').trim()
    await vi.waitFor(() => expect(actions('deploy_failed')).toHaveLength(4))
    await new Promise(r => setTimeout(r, Math.max(0, 2300 - (Date.now() - t0))))   // past the first commit's retry time
    expect(readFileSync(out, 'utf8').trim().split('\n')).toEqual([first, second, second, second])
    expect(h.merging()).toBe(0)
  })

  it('ships the tip of the branch the merge landed on; a workspace on another commit deploys nothing until it is back', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'deploy-'))
    const [out, applied] = [join(dir, 'ran'), join(dir, 'applied')]
    const { repo, eng, builder, typed } = org(`echo "$HOLON_DEPLOY_COMMIT" >> ${out}; [ -f ${applied} ] || exit 2`)
    const [b, c] = [builder('a.txt'), builder('c.txt')]
    expect((await h.mergeReport(eng.id, b.id)).merged).toBe(true)
    await vi.waitFor(() => expect(actions('deploy_blocked')).toHaveLength(1))   // the deploy stays wanted
    const tip = git(repo, 'rev-parse', 'main').trim()
    // Someone moves the shared folder to another branch with its own commit, then the migration is applied.
    git(repo, 'checkout', '-q', '-b', 'other'); git(repo, 'commit', '-q', '--allow-empty', '-m', 'other')
    writeFileSync(applied, '')
    for (const n of [1, 2]) {
      expect((await h.mergeReport(eng.id, c.id, 'false')).merged).toBe(false)   // a refused merge passes the deploy on
      await vi.waitFor(() => expect(actions('deploy_skipped')).toHaveLength(n))
    }
    await vi.waitFor(() => expect(h.merging()).toBe(0))
    expect(actions('deploy_skipped')[0].args).toMatchObject({ branch: 'main', commit: tip.slice(0, 7) })
    expect(typed.filter(t => t.includes('Deploy skipped'))).toHaveLength(1)
    expect(actions('deployed')).toHaveLength(0)
    git(repo, 'checkout', '-q', 'main')
    expect((await h.mergeReport(eng.id, c.id, 'false')).merged).toBe(false)
    await vi.waitFor(() => expect(actions('deployed')).toHaveLength(1))
    expect(readFileSync(out, 'utf8').trim().split('\n')).toEqual([tip, tip])   // the other branch's commit never reached the command
  })

  it('exit 2 is a migration that waits, not a failed deploy, and the Director hears of it once', async () => {
    const { eng, builder, typed } = org('echo apply migrations/0041_x.sql by hand; exit 2')
    expect((await h.mergeReport(eng.id, builder('a.txt').id)).merged).toBe(true)
    await vi.waitFor(() => expect(actions('deploy_blocked')).toHaveLength(1))
    expect(String(actions('deploy_blocked')[0].args.output)).toContain('0041_x.sql')
    // The deploy is still wanted: the next merge attempt, refused or not, runs the command again.
    expect((await h.mergeReport(eng.id, builder('c.txt').id, 'false')).merged).toBe(false)
    await vi.waitFor(() => expect(actions('deploy_blocked')).toHaveLength(2))
    await vi.waitFor(() => expect(h.merging()).toBe(0))
    expect(actions('deploy_failed')).toHaveLength(0)
    const lines = typed.filter(t => /deploy/i.test(t))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/migration must be applied by hand/)
    expect(lines[0]).toMatch(/Nothing was deployed and nothing was rolled back/)
    expect(lines[0]).toContain('0041_x.sql')
    expect(lines[0]).not.toMatch(/FAILED|fix forward/)
  })

  it('a merge waiting in the queue defers the deploy, but not past deployMaxWaitMs (merges back to back starved it)', async () => {
    const out = join(mkdtempSync(join(tmpdir(), 'deploy-')), 'ran')
    const { repo, eng, builder } = org(`echo "$HOLON_DEPLOY_COMMIT" >> ${out}`)
    ;(h as any).mergesInFlight++   // another merge waits behind this one, for the whole test
    try {
      expect((await h.mergeReport(eng.id, builder('a.txt').id)).merged).toBe(true)
      await vi.waitFor(() => expect(h.merging()).toBe(1))
      expect(actions('deploy_start')).toHaveLength(0)   // fresh: it defers to the merge behind it
      ;(h as any).deployMaxWaitMs = 0                   // the oldest undeployed merge has now waited too long
      expect((await h.mergeReport(eng.id, builder('b.txt').id)).merged).toBe(true)
      await vi.waitFor(() => expect(actions('deployed')).toHaveLength(1))
      expect(readFileSync(out, 'utf8').trim()).toBe(git(repo, 'rev-parse', 'HEAD').trim())
    } finally { (h as any).mergesInFlight-- }
  })

  it('an overdue deploy runs before the merges already queued behind it, not after them', async () => {
    const { eng, builder } = org('true')
    ;(h as any).deployMaxWaitMs = 0
    const ids = ['a.txt', 'b.txt', 'c.txt'].map(f => builder(f).id)
    const done = await Promise.all(ids.map(id => h.mergeReport(eng.id, id)))
    expect(done.every(r => r.merged)).toBe(true)
    await vi.waitFor(() => expect(h.merging()).toBe(0))
    const order = h.recentActions().map(a => a.action).filter(a => a === 'merged' || a === 'deployed')
    expect(order).toEqual(['merged', 'deployed', 'merged', 'deployed', 'merged', 'deployed'])
  })

  it('a refused merge deploys nothing, and with no deploy command nothing runs', async () => {
    const { eng, builder } = org()
    const b = builder('a.txt')
    expect((await h.mergeReport(eng.id, b.id)).merged).toBe(true)
    await vi.waitFor(() => expect(h.merging()).toBe(0))
    expect(actions('deploy_start')).toHaveLength(0)
    const out = join(mkdtempSync(join(tmpdir(), 'deploy-')), 'ran')
    h.setDeployCmd(`echo ran >> ${out}`)
    expect((await h.mergeReport(eng.id, b.id, 'false')).merged).toBe(true)   // already landed: no new work
    const c = builder('c.txt')
    expect((await h.mergeReport(eng.id, c.id, 'false')).merged).toBe(false)   // tests fail
    await vi.waitFor(() => expect(h.merging()).toBe(0))
    expect(actions('deploy_start')).toHaveLength(0)
    expect(existsSync(out)).toBe(false)
  })
})
