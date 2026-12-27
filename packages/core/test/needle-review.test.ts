import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Holon } from '../src/holon.ts'
import { Terminal } from '../src/terminal.ts'
import { mergeSettings, DEFAULT_SETTINGS } from '../src/org.ts'

const DAY = 24 * 60 * 60_000
const sh = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim()

// The tests run the clock days ahead, so commits are dated inside the window they ask about.
let n = 0
const landAt = (ms: number) => {
  const d = new Date(ms).toISOString()
  writeFileSync(join(repo, `f${++n}.ts`), String(n)); sh(repo, 'add', '.')
  execFileSync('git', ['-C', repo, 'commit', '-qm', `feat: change ${n}`], { env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_AUTHOR_DATE: d, GIT_COMMITTER_DATE: d } })
}

let home: string, repo: string, h: Holon, typed: { id: string; text: string }[]
beforeEach(() => {
  process.env.HOLON_FAKE_CLIS = '1'
  home = mkdtempSync(join(tmpdir(), 'holon-'))
  repo = join(home, 'repo'); mkdirSync(repo)
  sh(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'a.ts'), 'export const a = 1\n'); sh(repo, 'add', '.'); sh(repo, 'commit', '-qm', 'feat: ship the widget')
  h = new Holon({ home, socketPath: join(home, 'holon.sock'), mcpEntry: '/dev/null' })
  typed = []
  vi.spyOn(Terminal.prototype, 'type').mockImplementation(async function (this: Terminal, text: string) { typed.push({ id: (this as any).__id ?? '', text }) })
})
afterEach(() => { vi.restoreAllMocks(); h.shutdown() })

const director = (cli: 'claude' | 'codex' | 'opencode' = 'claude') => {
  const d = h.create({ label: 'Director', cli, cwd: repo, lead: true })
  ;(h as any).directive = { text: 'grow revenue', workspace: repo, directorId: d.id, goals: ['reach $1k MRR', 'cut signup steps'], deliverables: [], status: 'running', startedAt: '', shape: 'hierarchy', template: 'lean' }
  return d
}
const reviewers = () => h.list().filter(n => n.label === 'Needle Review')
const needleActions = () => h.recentActions().filter(a => a.action === 'needle_review')

describe('daily needle review', () => {
  it('first review is due 15 minutes after the daemon starts, then once a day', async () => {
    director()
    const t0 = Date.now(), MIN = 60_000
    landAt(t0 + 15 * MIN); landAt(t0 + DAY); landAt(t0 + 2 * DAY)
    expect(await h.needleReview(t0 + 10 * MIN)).toBeNull()          // a restarted daemon is not due yet
    expect(await h.needleReview(t0 + 16 * MIN)).toBeTruthy()        // no lastNeedleAt: 15 minutes is enough, not 24h
    expect(reviewers()).toHaveLength(1)
    expect(await h.needleReview(t0 + 20 * MIN)).toBeNull()          // one at a time
    ;(h as any).closeNeedle('done', 'x')
    expect(await h.needleReview(t0 + 3_600_000)).toBeNull()         // same day
    expect(await h.needleReview(t0 + DAY + 15 * MIN)).toBeNull()    // 24h after the last start has not passed (16 min in)
    expect(await h.needleReview(t0 + DAY + 17 * MIN)).toBeTruthy()  // next day
  })

  it('a reviewer restored after a daemon restart is closed, and the review runs again', async () => {
    const d = director()
    const t0 = Date.now()
    landAt(t0 + 15 * 60_000)
    const first = (await h.needleReview(t0 + 16 * 60_000))!
    expect(first).toBeTruthy()
    // The daemon restarts: the new process has the reviewer as a node but no memory of the review.
    ;(h as any).needle = null
    ;(h as any).needleBase = t0 + 100 * 60_000
    expect(await h.needleReview(t0 + 101 * 60_000)).toBeNull()      // closes the orphan, and is not due for 15 minutes
    expect(reviewers()).toHaveLength(0)
    expect(needleActions().some(a => String(a.args.failed).includes('orphaned'))).toBe(true)
    const again = await h.needleReview(t0 + 120 * 60_000)           // the day's review was not lost
    expect(again).toBeTruthy()
    expect(reviewers()).toHaveLength(1)
    expect(h.list().find(n => n.id === again)!.parentId).toBe(d.id)
  })

  it('a dark wake starts no review and spends nothing; the first real wake runs it', async () => {
    director()
    const t0 = Date.now()
    landAt(t0 + 15 * 60_000)
    h.darkWake = async () => true
    await h.awakeJobs(t0 + 16 * 60_000)
    expect(reviewers()).toHaveLength(0)
    expect((h as any).directive.lastNeedleAt).toBeUndefined()
    expect(h.recentActions().some(a => a.action === 'org_review' || a.action === 'heartbeat')).toBe(false)
    h.darkWake = async () => false
    await h.awakeJobs(t0 + 17 * 60_000)
    expect(reviewers()).toHaveLength(1)
  })

  it('can be turned off, and a time of day is honoured', async () => {
    director()
    h.setSettings({ needleReview: false })
    expect(await h.needleReview(Date.now() + 3 * DAY)).toBeNull()
    expect(DEFAULT_SETTINGS.needleReview).toBe(true)
    expect(mergeSettings(DEFAULT_SETTINGS, { needleReviewAt: 'nope' as any }).needleReviewAt).toBeNull()
    h.setSettings({ needleReview: true, needleReviewAt: '06:30' })
    const day = new Date(Date.now() + 2 * DAY); day.setHours(6, 0, 0, 0)
    landAt(day.getTime() - 3600_000)
    expect(await h.needleReview(day.getTime())).toBeNull()          // before 06:30
    day.setHours(6, 31, 0, 0)
    expect(await h.needleReview(day.getTime())).toBeTruthy()        // after it, not yet run today
    ;(h as any).closeNeedle('done', 'x')
    day.setHours(9, 0, 0, 0)
    expect(await h.needleReview(day.getTime())).toBeNull()          // already ran today
  })

  it('picks the other model family: claude -> codex, codex -> claude, opencode as fallback, never the same', async () => {
    const d = director('claude')
    landAt(Date.now() + DAY); landAt(Date.now() + 2 * DAY)
    expect(h.needleCli('claude')).toBe('codex')
    expect(h.needleCli('codex')).toBe('claude')
    expect(h.needleCli('opencode')).toBe('claude')
    ;(h as any).quotaOutUntil.codex = Date.now() + 10 * DAY      // out of quota
    expect(h.needleCli('claude')).toBe('opencode')
    ;(h as any).quotaOutUntil.opencode = Date.now() + 10 * DAY
    expect(h.needleCli('claude')).toBeNull()                       // never claude for a claude Director
    expect(await h.needleReview(Date.now() + DAY + 1000)).toBeNull()
    expect(needleActions().at(-1)!.args.skipped).toMatch(/no other model family/)
    ;(h as any).quotaOutUntil = {}
    const id = await h.needleReview(Date.now() + 2 * DAY + 5000)
    expect(h.list().find(n => n.id === id)!.cli).toBe('codex')
    expect(d.cli).toBe('claude')
  })

  it('falls back to opencode when the other family is not installed', async () => {
    delete process.env.HOLON_FAKE_CLIS
    try {
      const real = await import('../src/adapters.ts')
      const missing = (c: string) => c === 'claude' || c === 'opencode' ? true : false
      vi.spyOn(h as any, 'installed').mockImplementation(((c: string) => missing(c)) as any)
      expect(h.needleCli('claude')).toBe('opencode')
      expect(real.CLIS).toContain('opencode')
    } finally { process.env.HOLON_FAKE_CLIS = '1' }
  })

  it('briefs the reviewer with the goals, the last 24h of commits, and the read-only report format', async () => {
    const d = director('claude')
    landAt(Date.now() + DAY)
    const id = (await h.needleReview(Date.now() + DAY + 1000))!
    const node = h.list().find(n => n.id === id)!
    expect(node.readOnly).toBe(true)
    expect(node.parentId).toBe(d.id)
    expect(node.worktree).toBeUndefined()
    const brief = typed.map(t => t.text).join('\n')
    expect(brief).toContain('reach $1k MRR')
    expect(brief).toContain('cut signup steps')
    // The log is a file, not typed: the brief names it and the commit count per repo, and stays short.
    expect(brief.length).toBeLessThan(3000)
    expect(brief).toMatch(/: 1 commit\n/)
    const file = brief.match(/is in (\S+\.log);/)![1]
    expect(file.startsWith(join(home, 'needle'))).toBe(true)
    const log = readFileSync(file, 'utf8')
    expect(log).toMatch(/feat: change \d/)
    expect(log).toMatch(/f\d+\.ts \| 1 \+/)                              // stats
    expect(brief).not.toMatch(/feat: change/)
    expect(brief).toMatch(/do not edit files, commit, push/)
    expect(brief).toMatch(/four parts/)
    expect(brief).toMatch(/4\) any real bugs you found, each as file:line with what breaks \(read the diff before you claim one\)/)
    expect(brief).toMatch(/Start from the numbers/)
    expect(brief).toMatch(/bottleneck/)
    expect(brief).toMatch(/moved nothing/)
    expect(brief).toMatch(/1-3 changes most likely to move a number this week/)
    expect(brief).toMatch(/the org or the owner/)
    expect(brief).toContain(`to "${d.id}"`)
  })

  it('puts each goal metric, value, changedAt, flat duration and recent history in the brief', async () => {
    director('claude')
    const now = Date.now() + DAY + 1000
    const iso = (ms: number) => new Date(ms).toISOString()
    const dir = (h as any).directive
    dir.goalMetrics = [
      { name: 'pilot replies', cmd: 'echo 0', value: 0, changedAt: iso(now - 3 * DAY - 3600_000) },
      { name: 'paid users', cmd: 'echo 4', value: 4, changedAt: iso(now - 5 * 3600_000) },
    ]
    writeFileSync(join(home, 'goal-history.jsonl'), [
      { at: iso(now - 9 * DAY), name: 'pilot replies', value: 2 },
      { at: iso(now - 3 * DAY - 3600_000), name: 'pilot replies', value: 0 },
      { at: iso(now - 5 * 3600_000), name: 'paid users', value: 4 },
    ].map(r => JSON.stringify(r)).join('\n') + '\n')
    landAt(now - 1000)
    await h.needleReview(now)
    const brief = typed.map(t => t.text).join('\n')
    expect(brief).toContain('metric: pilot replies = 0')
    expect(brief).toContain(`changedAt ${iso(now - 3 * DAY - 3600_000)}; flat for 3d`)
    expect(brief).toContain('metric: paid users = 4')
    expect(brief).toContain('flat for 5h')
    expect(brief).toContain(`${iso(now - 9 * DAY)} 2; ${iso(now - 3 * DAY - 3600_000)} 0`)
    expect(brief.length).toBeLessThan(3000)
  })

  it('leaves out commits older than 24h and skips the review when nothing landed', async () => {
    director()
    expect(await h.needleReview(Date.now() + 30 * DAY)).toBeNull()  // everything is older than 24h at that time
    expect(needleActions().at(-1)!.args.skipped).toMatch(/no commits/)
    expect(reviewers()).toHaveLength(0)
  })

  it('closes the reviewer after it messages the Director, and logs needle_review with the result', async () => {
    const d = director('claude')
    landAt(Date.now() + DAY)
    const id = (await h.needleReview(Date.now() + DAY + 1000))!
    expect(reviewers()).toHaveLength(1)
    await h.message(id, d.id, 'Moved: MRR goal. Polish: renames. Bug: a.ts:1. Tomorrow: 1) fix signup.')
    expect(reviewers()).toHaveLength(0)
    const done = needleActions().at(-1)!
    expect(done.args.result).toContain('Bug: a.ts:1')
    expect(typed.some(t => t.text.includes('[message from Needle Review'))).toBe(true)
    expect(h.recentActions().some(a => a.action === 'needle_review' && a.args.started)).toBe(true)
  })

  it('closes a reviewer that never reports once its time is up', async () => {
    director()
    const t = Date.now() + DAY + 1000
    landAt(t - 1000)
    await h.needleReview(t)
    for (let at = t + 60_000; at <= t + h.needleTimeoutMs; at += 60_000) await h.needleReview(at)
    expect(reviewers()).toHaveLength(1)
    await h.needleReview(t + h.needleTimeoutMs + 60_000)
    expect(reviewers()).toHaveLength(0)
    expect(needleActions().at(-1)!.args.failed).toBeTruthy()
  })

  it('time the machine sleeps does not count against the reviewer', async () => {
    director()
    const t = Date.now() + DAY + 1000
    landAt(t - 1000)
    await h.needleReview(t)
    const slept = h.needleTimeoutMs + 60_000
    await h.needleReview(t + slept)
    expect(reviewers()).toHaveLength(1)
    expect(needleActions().some(a => a.args.failed)).toBe(false)
    for (let at = t + slept + 60_000; at <= t + slept + h.needleTimeoutMs; at += 60_000) await h.needleReview(at)
    expect(reviewers()).toHaveLength(1)
    await h.needleReview(t + slept + h.needleTimeoutMs + 60_000)
    expect(reviewers()).toHaveLength(0)
  })

  it('a large day of commits stays out of the typed brief', async () => {
    director()
    landAt(Date.now() + DAY - 5000)
    for (let i = 0; i < 300; i++) { writeFileSync(join(repo, `big${i}.ts`), 'x'); if (i % 20 === 19) landAt(Date.now() + DAY - 4000) }
    landAt(Date.now() + DAY - 3000)
    await h.needleReview(Date.now() + DAY + 1000)
    const brief = typed.map(t => t.text).join('\n')
    expect(brief.length).toBeLessThan(3000)
    expect(readFileSync(brief.match(/is in (\S+\.log);/)![1], 'utf8').length).toBeGreaterThan(brief.length)
  })
})

describe("needle review coverage across skips, failures and sleep", () => {
  const briefCommits = () => { const t = typed.map(x => x.text).join("\n"); const f = t.match(/is in (\S+\.log);/); return f ? readFileSync(f[1], "utf8") : "" }
  const subjects = (log: string) => [...log.matchAll(/feat: change (\d+)/g)].map(m => Number(m[1])).sort((a, b) => a - b)

  it("a quota skip keeps the day: the next review reads its commits, and the attempt cadence holds", async () => {
    director("claude")
    const t0 = Date.now() + DAY
    landAt(t0 - 3600_000); const first = n
    ;(h as any).quotaOutUntil = { codex: t0 + DAY, opencode: t0 + DAY }
    expect(await h.needleReview(t0)).toBeNull()
    expect(needleActions().at(-1)!.args.skipped).toMatch(/no other model family/)
    expect((h as any).directive.lastNeedleAt).toBe(new Date(t0).toISOString())     // the attempt still counts for cadence
    expect((h as any).directive.needleCoveredTo).toBe(new Date(t0 - DAY).toISOString())   // but covers nothing past the window start
    ;(h as any).quotaOutUntil = {}
    expect(await h.needleReview(t0 + 3600_000)).toBeNull()                         // not due again the same day
    landAt(t0 + DAY - 3600_000); const second = n
    typed = []
    expect(await h.needleReview(t0 + DAY + 1000)).toBeTruthy()
    expect(subjects(briefCommits())).toEqual([first, second])                      // the skipped day is not dropped
    expect(typed.map(x => x.text).join("\n")).toContain(`from ${new Date(t0 - DAY).toISOString()} to ${new Date(t0 + DAY + 1000).toISOString()} (2d): the commits no delivered review has covered yet`)
  })

  it("a reviewer that times out leaves its window for the next one", async () => {
    director()
    const t0 = Date.now() + DAY
    landAt(t0 - 1000); const first = n
    await h.needleReview(t0)
    for (let at = t0 + 60_000; at <= t0 + h.needleTimeoutMs + 60_000; at += 60_000) await h.needleReview(at)   // closed, no report
    expect(needleActions().at(-1)!.args.failed).toBeTruthy()
    expect((h as any).directive.needleCoveredTo).toBe(new Date(t0 - DAY).toISOString())
    landAt(t0 + DAY + 1000); const second = n
    typed = []
    await h.needleReview(t0 + DAY + 2000)
    expect(subjects(briefCommits())).toEqual([first, second])
  })

  it("a delivered review covers its window: the next one does not re-read old work", async () => {
    const d = director()
    const t0 = Date.now() + DAY
    landAt(t0 - 1000); const first = n
    const id = (await h.needleReview(t0))!
    await h.message(id, d.id, "report")
    expect((h as any).directive.needleCoveredTo).toBe(new Date(t0).toISOString())
    landAt(t0 + DAY - 1000); const second = n
    typed = []
    await h.needleReview(t0 + DAY + 1000)
    const read = subjects(briefCommits())
    expect(read).toEqual([second])
    expect(read).not.toContain(first)
  })

  it("after a long sleep the review reaches back past 24h, but never more than a week", async () => {
    const d = director()
    const t0 = Date.now() + DAY
    landAt(t0 - 1000)
    await h.message((await h.needleReview(t0))!, d.id, "report")
    landAt(t0 + DAY + 12 * 3600_000); const mid = n                                // the Mac sleeps until t0 + 3 days
    typed = []
    await h.needleReview(t0 + 3 * DAY)
    expect(subjects(briefCommits())).toEqual([mid])                               // 1 day before wake-up would have missed it
    ;(h as any).closeNeedle("timed out")
    // Ten days later with nothing delivered: only the last week is read.
    landAt(t0 + 4 * DAY); const old = n
    landAt(t0 + 12 * DAY); const recent = n
    typed = []
    await h.needleReview(t0 + 13 * DAY)
    const read = subjects(briefCommits())
    expect(read).toEqual([recent])
    expect(read).not.toContain(old)
    expect(read).not.toContain(mid)
  })

  // git errors also return no commits: an unreadable repo must not pass as an empty window.
  const breakRepo = (r: string) => { renameSync(join(r, ".git"), join(r, ".git-off")); writeFileSync(join(r, ".git"), "gitdir: /nonexistent\n") }
  const fixRepo = (r: string) => { rmSync(join(r, ".git")); renameSync(join(r, ".git-off"), join(r, ".git")) }

  it("an unreadable workspace keeps the window, starts no reviewer, and the commits are read once it recovers", async () => {
    director()
    const t0 = Date.now() + DAY
    landAt(t0 - 3600_000); const first = n
    breakRepo(repo)
    expect(await h.needleReview(t0)).toBeNull()
    expect(reviewers()).toHaveLength(0)                                            // no agent was started
    expect(needleActions().at(-1)!.args.skipped).toMatch(/could not read .* @ HEAD; the window from .* is kept/)
    expect((h as any).directive.needleCoveredTo).toBe(new Date(t0 - DAY).toISOString())
    fixRepo(repo)
    landAt(t0 + DAY - 3600_000); const second = n
    typed = []
    expect(await h.needleReview(t0 + DAY + 1000)).toBeTruthy()
    expect(reviewers()).toHaveLength(1)
    expect(subjects(briefCommits())).toEqual([first, second])
  })

  it("a report with one repo unreadable does not move the cursor past that repo's commits", async () => {
    const d = director()
    const other = join(home, "other"); mkdirSync(other); sh(other, "init", "-q", "-b", "main")
    writeFileSync(join(other, "b.ts"), "b"); sh(other, "add", "."); sh(other, "commit", "-qm", "base")
    writeFileSync(join(home, "landed-refs.json"), JSON.stringify([{ repo: other, ref: "main" }]))
    const t0 = Date.now() + DAY
    landAt(t0 - 1000)
    breakRepo(other)
    const id = (await h.needleReview(t0))!
    expect(id).toBeTruthy()
    expect(typed.map(x => x.text).join("\n")).toContain(`Could not read ${other} @ main; the next review reads this window again.`)
    await h.message(id, d.id, "report")
    expect((h as any).directive.needleCoveredTo).toBe(new Date(t0 - DAY).toISOString())
  })

  it("the brief names the 7-day limit when unreviewed work is older", async () => {
    const d = director()
    const t0 = Date.now() + DAY
    landAt(t0 - 1000)
    await h.message((await h.needleReview(t0))!, d.id, "report")
    landAt(t0 + 9 * DAY)
    typed = []
    await h.needleReview(t0 + 10 * DAY)
    const since = new Date(t0 + 3 * DAY).toISOString()
    expect(typed.map(x => x.text).join("\n")).toContain(`from ${since} to ${new Date(t0 + 10 * DAY).toISOString()} (7d): the 7d limit; unreviewed commits before ${since} are left out.`)
  })

  it("a window with no commits counts as covered", async () => {
    director()
    const t0 = Date.now() + 30 * DAY
    expect(await h.needleReview(t0)).toBeNull()
    expect((h as any).directive.needleCoveredTo).toBe(new Date(t0).toISOString())
  })
})
