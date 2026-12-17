import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Holon } from '../src/holon.ts'

// An org, 12-09 and 12-10: about 10 Codex reviewers sat quiet at an empty composer and never
// called verdict; each asker waited the full 20 minutes. 18 more reviewers were spawned on a Codex
// pool already known to be out of quota. A timeout left no action at all.

let home: string
let h: Holon
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'holon-'))
  h = new Holon({ home, socketPath: join(home, 'holon.sock'), mcpEntry: '/dev/null' })
})
afterEach(() => h.shutdown())

const setup = () => {
  const dir = h.create({ label: 'Director', cli: 'shell', cwd: home, lead: true })
  ;(h as any).directive = { text: 't', workspace: home, directorId: dir.id, goals: [], deliverables: [], status: 'running', startedAt: '' }
  ;(h as any).clearStartup = async () => {}
  h.reviewPollMs = 50
  return dir
}
const actions = (name: string) => h.recentActions().filter(a => a.action === name)
const reviewer = () => h.list().find(n => n.label.startsWith('Reviewer'))

it('a reviewer idle with no verdict is nudged once, then the next reviewer takes over', async () => {
  const dir = setup()
  h.reviewIdleMs = 400
  const pending = h.secondOpinion(dir.id, 'Ship it?', 'tests green', 15_000, [{ cli: 'shell' }, { cli: 'shell' }])
  await vi.waitFor(() => expect(actions('reviewer_nudge')).toHaveLength(1), { timeout: 5000, interval: 50 })
  const first = reviewer()!
  expect(actions('reviewer_nudge')[0].args).toMatchObject({ id: first.label.split(' ')[1], cli: 'shell' })
  await vi.waitFor(() => expect(reviewer()?.id).not.toBe(first.id), { timeout: 5000, interval: 50 })
  const second = reviewer()!
  h.verdict(second.id, second.label.split(' ')[1], 'approve', 'diff checks out')
  const v = await pending
  expect(v).toMatchObject({ decision: 'approve', failover: ['shell'] })
  expect(actions('reviewer_nudge')).toHaveLength(1)
  expect(actions('reviewer_failover')).toHaveLength(1)
})

it('the default reviewer order skips a pool known to be out of quota', async () => {
  const dir = setup()
  ;(h as any).quotaOutUntil.codex = Date.now() + 60 * 60_000
  const pending = h.secondOpinion(dir.id, 'Ship it?', 'tests green')
  await vi.waitFor(() => expect(reviewer()).toBeTruthy())
  expect(reviewer()!.cli).toBe('opencode')
  h.verdict(reviewer()!.id, reviewer()!.label.split(' ')[1], 'approve', 'fine')
  await pending
  expect(actions('second_opinion').map(a => a.args.cli)).toEqual(['opencode'])
})

it('with every pool walled, the last one is still asked, so the asker hears when it resets', async () => {
  const dir = setup()
  for (const c of ['codex', 'opencode', 'claude']) (h as any).quotaOutUntil[c] = Date.now() + 60 * 60_000
  const pending = h.secondOpinion(dir.id, 'Ship it?', 'tests green')
  await vi.waitFor(() => expect(reviewer()).toBeTruthy())
  expect(reviewer()!.cli).toBe('claude')
  h.verdict(reviewer()!.id, reviewer()!.label.split(' ')[1], 'approve', 'fine')
  await pending
})

it('a reviewer the asker named is tried even on a walled pool', async () => {
  const dir = setup()
  ;(h as any).quotaOutUntil.codex = Date.now() + 60 * 60_000
  const pending = h.secondOpinion(dir.id, 'Ship it?', 'tests green', undefined, [{ cli: 'codex' }])
  await vi.waitFor(() => expect(reviewer()).toBeTruthy())
  expect(reviewer()!.cli).toBe('codex')
  h.verdict(reviewer()!.id, reviewer()!.label.split(' ')[1], 'approve', 'fine')
  await pending
})

it('a timeout is logged as second_opinion_timeout', async () => {
  const dir = setup()
  const v = await h.secondOpinion(dir.id, 'Ship it?', 'tests green', 400, [{ cli: 'shell' }])
  expect(v.decision).toBe('none')
  const t = actions('second_opinion_timeout')
  expect(t).toHaveLength(1)
  expect(t[0].args).toMatchObject({ id: actions('second_opinion')[0].args.id, cli: 'shell', waitedMin: 0 })
})

// Review of the change: a walled Codex left out of the order left the asker with no word of it.
it('a walled pool left out of the order is named in the answer, with when its limit resets', async () => {
  const dir = setup()
  const until = Date.now() + 60 * 60_000
  ;(h as any).quotaOutUntil.codex = until
  const pending = h.secondOpinion(dir.id, 'Ship it?', 'tests green')
  await vi.waitFor(() => expect(reviewer()).toBeTruthy())
  h.verdict(reviewer()!.id, reviewer()!.label.split(' ')[1], 'approve', 'fine')
  const v = await pending
  expect(v).toMatchObject({ decision: 'approve', failover: ['codex'] })
  expect(v.reasoning).toMatch(/^Reviewer: opencode[^.]*\. FAILOVER: codex could not answer, so this is not a codex verdict\. Why: codex out of quota \(not asked\); its limit resets about /)
  expect(v.reasoning).toContain(new Date(until).toISOString().slice(0, 16))
  // Nothing was spawned on the walled pool, so no failover is logged (health counts asks as second_opinion minus failovers).
  expect(actions('reviewer_failover')).toHaveLength(0)
})

it('an ask that ends with no verdict after an idle failover is logged, with idle as the reason', async () => {
  const dir = setup()
  h.reviewIdleMs = 300
  const v = await h.secondOpinion(dir.id, 'Ship it?', 'tests green', 15_000, [{ cli: 'shell' }])
  expect(v.decision).toBe('none')
  expect(v.reasoning).toMatch(/no reviewer could answer \(shell idle after a nudge\)/)
  expect(actions('reviewer_failover')[0].args).toMatchObject({ from: 'shell', why: 'idle after a nudge' })
  const none = actions('second_opinion_none')
  expect(none).toHaveLength(1)
  expect(none[0].args).toMatchObject({ tried: 'shell idle after a nudge' })
})

it('a reviewer whose screen keeps changing is never nudged', async () => {
  const dir = setup()
  h.reviewIdleMs = 400
  const pending = h.secondOpinion(dir.id, 'Ship it?', 'tests green', 15_000, [{ cli: 'shell' }])
  await vi.waitFor(() => expect(actions('second_opinion')).toHaveLength(1))
  const r = reviewer()!
  await h.type(null, r.id, 'i=0; while :; do i=$((i+1)); echo tick $i; sleep 0.1; done')
  await new Promise(res => setTimeout(res, 2500))
  expect(actions('reviewer_nudge')).toHaveLength(0)
  h.verdict(r.id, r.label.split(' ')[1], 'approve', 'fine')
  expect(await pending).toMatchObject({ decision: 'approve' })
})

it('a reviewer nudged just before the Mac slept gets its full wait after the wake', async () => {
  const dir = setup()
  h.reviewIdleMs = 1000
  let slept = 0
  const real = Date.now.bind(Date)
  const spy = vi.spyOn(Date, 'now').mockImplementation(() => real() + slept)
  try {
    const pending = h.secondOpinion(dir.id, 'Ship it?', 'tests green', 60_000, [{ cli: 'shell' }, { cli: 'shell' }])
    await vi.waitFor(() => expect(actions('reviewer_nudge')).toHaveLength(1), { timeout: 5000, interval: 20 })
    slept = 5 * 60_000
    await new Promise(res => setTimeout(res, 500))
    expect(actions('reviewer_failover')).toHaveLength(0)
    await vi.waitFor(() => expect(actions('reviewer_failover')).toHaveLength(1), { timeout: 5000, interval: 20 })
    const second = reviewer()!
    h.verdict(second.id, second.label.split(' ')[1], 'approve', 'fine')
    await pending
  } finally { spy.mockRestore() }
})

it('a timeout counts the wait of the reviewer that timed out, not the whole ask', async () => {
  const dir = setup()
  h.reviewIdleMs = 3 * 60_000
  let skew = 0
  const real = Date.now.bind(Date)
  const spy = vi.spyOn(Date, 'now').mockImplementation(() => real() + skew)
  try {
    // The clock runs 20 s per 60 ms: the first reviewer idles out after 6 to 9 minutes, the second times out at 12.
    const pending = h.secondOpinion(dir.id, 'Ship it?', 'tests green', 12 * 60_000, [{ cli: 'shell' }, { cli: 'shell' }])
    let done = false
    void pending.then(() => { done = true })
    while (!done) {
      if (actions('reviewer_failover').length) h.reviewIdleMs = 60 * 60_000
      skew += 20_000
      await new Promise(res => setTimeout(res, 60))
    }
    expect(actions('reviewer_failover')).toHaveLength(1)
    expect(actions('second_opinion_timeout')[0].args.waitedMin).toBeLessThan(7)
  } finally { spy.mockRestore() }
})
