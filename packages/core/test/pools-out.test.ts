import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Holon } from '../src/holon.ts'
import type { Plan } from '../src/plans.ts'

let home: string
let h: Holon
let plans: Plan[] = []
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'holon-'))
  plans = []
  h = new Holon({ home, socketPath: join(home, 'holon.sock'), mcpEntry: '/dev/null', plans: async () => plans })
})
afterEach(() => h.shutdown())

const wall = async (id: string) => {
  await h.wait(null, id, 2000, 20000)
  await h.type(null, id, "printf 'You have hit your usage limit.\\n'")
  await h.wait(null, id, 1000)
}

it('pauses the org until the earliest reset when every pool it can use is out, then resumes on its own', async () => {
  const lead = h.create({ label: 'Lead', cli: 'claude', cwd: home, grade: 2 })
  const eng = h.create({ label: 'Eng', cli: 'opencode', cwd: home, grade: 0, parentId: lead.id })
  const now = Date.now() + 30_000
  ;(h as any).quotaOutUntil = { claude: now + 3 * 3600_000, codex: now + 3 * 3600_000 }   // both paid pools are out for 3h
  await wall(eng.id)
  await h.heal(now, false)
  // opencode has no reset time of its own: the retry window (60 min) is the earliest return.
  expect(h.paused).toMatchObject({ until: new Date(now + 60 * 60_000).toISOString() })
  expect(h.paused!.reason).toMatch(/every model pool .* is out/)
  expect(h.list().filter(n => n.cli !== 'shell')).toEqual([])
  expect(h.recentActions().find(a => a.action === 'pools_out')?.args).toMatchObject({ pools: ['claude', 'opencode'] })

  expect(await h.wake(now + 59 * 60_000)).toBe(0)
  expect(h.paused).not.toBeNull()
  expect(await h.wake(now + 61 * 60_000)).toBe(2)
  expect(h.paused).toBeNull()
  expect(h.list().map(n => n.id).sort()).toEqual([lead.id, eng.id].sort())
})

it('uses the vendor reset time from the plan when it has one', async () => {
  const eng = h.create({ label: 'Eng', cli: 'claude', cwd: home, grade: 2 })
  const now = Date.now() + 30_000
  const reset = new Date(now + 2 * 3600_000).toISOString()
  plans = [{ provider: 'Claude', bars: [{ label: '5-hour', usedPct: 100, resetsAt: reset }, { label: 'week', usedPct: 40 }], checkedAt: '' }]
  ;(h as any).quotaOutUntil = { opencode: now + 5 * 3600_000 }
  await wall(eng.id)
  await h.heal(now, false)
  expect(h.paused).toMatchObject({ until: reset })
})

it('keeps working while one pool still has room', async () => {
  const eng = h.create({ label: 'Eng', cli: 'opencode', cwd: home, grade: 0 })
  h.create({ label: 'Lead', cli: 'claude', cwd: home, grade: 2 })
  await wall(eng.id)
  await h.heal(Date.now() + 30_000, false)
  expect(h.paused).toBeNull()
})

it('a manual pause never resumes on its own', async () => {
  h.create({ label: 'Eng', cli: 'opencode', cwd: home, grade: 0 })
  h.pause('owner')
  expect(await h.wake(Date.now() + 365 * 864e5)).toBe(0)
  expect(h.paused).toMatchObject({ reason: 'owner' })
})

it('a wall that names its reset (a model-only limit the plan bars do not show) pauses until that time, not for one retry window', async () => {
  const dir = h.create({ label: 'Director', cli: 'claude', cwd: home, grade: 3 })
  ;(h as any).directive = { directorId: dir.id, status: 'running' }
  const now = Date.now() + 30_000
  plans = [{ provider: 'Claude', bars: [{ label: 'week', usedPct: 94 }], checkedAt: '' }]
  ;(h as any).quotaOutUntil = { opencode: now + 30 * 3600_000 }
  await h.wait(null, dir.id, 2000, 20000)
  await h.type(null, dir.id, "printf 'You have hit your Fable limit · resets 11am (America/Los_Angeles)\\nUsage limit reached · limit resets 11am\\n'")
  await h.wait(null, dir.id, 1000)
  await h.heal(now, false)
  // The first whole minute after now that a Los Angeles clock reads 11:00, whatever zone the host is in.
  const la = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hourCycle: 'h23', hour: 'numeric', minute: 'numeric' })
  let eleven = Math.floor(now / 60_000) * 60_000 + 60_000
  while (la.format(eleven) !== '11:00') eleven += 60_000
  expect(eleven - now).toBeLessThanOrEqual(25 * 3600_000)
  expect(h.paused).toMatchObject({ until: new Date(eleven).toISOString() })
})

it('a stated reset inside the retry window holds only until then', async () => {
  const dir = h.create({ label: 'Director', cli: 'claude', cwd: home, grade: 3 })
  ;(h as any).directive = { directorId: dir.id, status: 'running' }
  const now = Date.now() + 30_000
  const at = new Date(now + 10 * 60_000); at.setSeconds(0, 0)
  const clock = at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).replace(' ', '').toLowerCase()
  plans = [{ provider: 'Claude', bars: [{ label: 'week', usedPct: 94 }], checkedAt: '' }]
  ;(h as any).quotaOutUntil = { opencode: now + 30 * 3600_000 }
  await h.wait(null, dir.id, 2000, 20000)
  await h.type(null, dir.id, `printf 'Usage limit reached · limit resets ${clock}\\n'`)
  await h.wait(null, dir.id, 1000)
  await h.heal(now, false)
  expect(h.paused).toMatchObject({ until: at.toISOString() })
})

// An org, 12-08: paused 09:23Z until the stated 19:00Z reset; quota_reopen read the Claude pool open
// at 09:27Z and the org still stood still another 588 min.
it('a pools-out pause ends when a fresh plan read reopens the pool, not at the reset the wall stated', async () => {
  const dir = h.create({ label: 'Director', cli: 'claude', cwd: home, grade: 3 })
  ;(h as any).directive = { text: 't', workspace: home, directorId: dir.id, goals: [], deliverables: [], status: 'running', startedAt: new Date().toISOString() }
  const now = Date.now() + 30_000
  plans = [{ provider: 'Claude', bars: [{ label: 'week', usedPct: 94 }], checkedAt: '' }]
  ;(h as any).quotaOutUntil = { opencode: now + 30 * 3600_000 }
  await h.wait(null, dir.id, 2000, 20000)
  const at = new Date(now + 3 * 3600_000); at.setSeconds(0, 0)
  const clock = at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).replace(' ', '').toLowerCase()
  await h.type(null, dir.id, `printf 'Usage limit reached · limit resets ${clock}\\n'`)
  await h.wait(null, dir.id, 1000)
  await h.heal(now, false)
  expect(h.paused).toMatchObject({ until: at.toISOString() })
  expect(h.paused!.reason).toMatch(/every model pool/)
  plans = [{ provider: 'Claude', bars: [{ label: 'week', usedPct: 94 }, { label: '5-hour', usedPct: 10 }], checkedAt: new Date(now + 4 * 60_000).toISOString() }]
  await h.refreshPools(now + 5 * 60_000)
  expect(h.recentActions().map(a => a.action)).toEqual(expect.arrayContaining(['quota_reopen', 'wake', 'resume']))
  expect(h.paused).toBeNull()
  expect(h.list().map(n => n.id)).toEqual([dir.id])
})

it('a reopen leaves a pause for any other reason alone', async () => {
  h.create({ label: 'Eng', cli: 'claude', cwd: home, grade: 2 })
  const now = Date.now()
  h.pause('daily cap $5 reached ($6 spent today); resumes at midnight', now + 3600_000)
  ;(h as any).quotaOutUntil = { claude: now + 3600_000 }
  plans = [{ provider: 'Claude', bars: [{ label: 'week', usedPct: 2 }], checkedAt: new Date(now).toISOString() }]
  await h.refreshPools(now)
  expect(h.recentActions().some(a => a.action === 'quota_reopen')).toBe(true)
  expect(h.paused?.reason).toMatch(/daily cap/)
})

// A pause for the Claude pool, with the Director on the grade 3 model (it waits out its wall).
async function walledDirector() {
  h.setSettings({ privacy: 'strict' })
  const dir = h.create({ label: 'Director', cli: 'claude', cwd: home, grade: 3, lead: true })
  ;(h as any).directive = { text: 't', workspace: home, directorId: dir.id, goals: [], deliverables: [], status: 'running', startedAt: new Date().toISOString() }
  const now = Date.now() + 30_000
  const at = new Date(now + 3 * 3600_000); at.setSeconds(0, 0)
  const clock = at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).replace(' ', '').toLowerCase()
  const hit = async () => {
    await h.wait(null, dir.id, 2000, 20000)
    await h.type(null, dir.id, `printf 'You have hit your Opus limit · resets ${clock}\\n'`)
    await h.wait(null, dir.id, 1000)
  }
  await hit()
  await h.heal(now, false)
  expect(h.paused).toMatchObject({ until: at.toISOString() })
  return { dir, now, at, hit }
}
const room = (provider: string, t: number): Plan => ({ provider, bars: [{ label: 'week', usedPct: 40 }], checkedAt: new Date(t).toISOString() })
const count = (action: string) => h.recentActions().filter(a => a.action === action).length

it('a reopen of a pool the pause was not for leaves it paused', async () => {
  const { now, at } = await walledDirector()
  ;(h as any).quotaOutUntil.codex = now + 3600_000   // the owner's Codex week was full too; no seat here uses it
  plans = [{ provider: 'Claude', bars: [{ label: '5-hour', usedPct: 100, resetsAt: at.toISOString() }], checkedAt: new Date(now + 4 * 60_000).toISOString() }, room('Codex', now + 4 * 60_000)]
  await h.refreshPools(now + 5 * 60_000)
  expect(count('quota_reopen')).toBe(1)
  expect(h.paused).toMatchObject({ until: at.toISOString() })
})

it('a daemon restart during the pause does not bring the old hold back', async () => {
  const { dir, now, at } = await walledDirector()
  h.shutdown()
  h = new Holon({ home, socketPath: join(home, 'holon.sock'), mcpEntry: '/dev/null', plans: async () => plans })
  expect(await h.restore()).toBe(0)
  plans = [room('Claude', Date.parse(h.paused!.at) - 1000)]   // read before the pause: it says nothing about the wall
  await h.refreshPools(now + 4 * 60_000)
  expect(h.paused).toMatchObject({ until: at.toISOString() })
  plans = [room('Claude', now + 4 * 60_000)]
  await h.refreshPools(now + 5 * 60_000)
  expect(h.paused).toBeNull()
  expect(h.list().map(n => n.id)).toEqual([dir.id])
})

it('a wall back before its stated reset is one the plan bars do not show: the second pause holds until that reset', async () => {
  const { now, at, hit } = await walledDirector()
  plans = [room('Claude', now + 4 * 60_000)]
  await h.refreshPools(now + 5 * 60_000)
  expect(h.paused).toBeNull()
  await hit()
  await h.heal(now + 25 * 60_000, false)
  expect(h.paused).toMatchObject({ until: at.toISOString() })
  plans = [room('Claude', now + 29 * 60_000)]
  await h.refreshPools(now + 30 * 60_000)
  expect(h.paused).toMatchObject({ until: at.toISOString() })
  expect([count('pause'), count('resume')]).toEqual([2, 1])
  expect(await h.wake(at.getTime() + 1000)).toBe(1)
}, 60_000)

// An org, 12-08 01:43Z: a grade 2 report walled while its Director was out too.
it('a report walled on its own model moves to its grade\'s model; the pool stays open and the org keeps working', async () => {
  h.setSettings({ privacy: 'strict' })
  const dir = h.create({ label: 'Director', cli: 'claude', cwd: home, grade: 3, lead: true })
  ;(h as any).directive = { text: 't', workspace: home, directorId: dir.id, goals: [], deliverables: [], status: 'running', startedAt: new Date().toISOString() }
  const pixel = h.create({ label: 'Design Pixel', cli: 'claude', model: 'fable', grade: 2, cwd: home, parentId: dir.id })
  const seat = () => (h as any).nodes.get(pixel.id).info
  const now = Date.now() + 30_000
  const at = new Date(now + 3 * 3600_000); at.setSeconds(0, 0)
  const clock = at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).replace(' ', '').toLowerCase()
  const hit = async (model: string) => {
    await h.wait(null, pixel.id, 2000, 20000)
    await h.type(null, pixel.id, `clear; printf 'You have hit your ${model} limit · resets ${clock}\\n'`)
    await h.wait(null, pixel.id, 1000)
  }
  await hit('Fable')
  await h.heal(now, false)
  expect(seat()).toMatchObject({ cli: 'claude', model: 'sonnet', grade: 2 })
  expect((h as any).quotaOutUntil.claude ?? 0).toBe(0)
  expect(h.paused).toBeNull()

  // Its grade's model walls too: one grade down, and not back up before the reset that wall states.
  await hit('Sonnet')
  await h.heal(now + 25 * 60_000, false)
  expect(seat()).toMatchObject({ model: 'haiku', grade: 1, gradeFrom: 2 })
  expect(h.paused).toBeNull()
  await h.wait(null, pixel.id, 2000, 20000)
  expect(await h.regrade(now + 2 * 3600_000)).toEqual([])

  // Nothing lower is left: the seat waits, the Director works on.
  await hit('Haiku')
  await h.heal(now + 50 * 60_000, false)
  expect(seat().blockedUntil).toBe(at.getTime())
  expect((h as any).quotaOutUntil.claude ?? 0).toBe(0)
  expect(h.paused).toBeNull()
  expect(h.list().map(n => n.id)).toContain(dir.id)
  await h.wait(null, pixel.id, 2000, 20000)
  expect(await h.regrade(at.getTime() + 1000)).toEqual([pixel.id])
  expect(seat()).toMatchObject({ model: 'sonnet', grade: 2 })
}, 90_000)

it('a report walled on the whole plan still closes the pool', async () => {
  h.setSettings({ privacy: 'strict' })
  const eng = h.create({ label: 'Eng', cli: 'claude', model: 'fable', cwd: home, grade: 2 })
  await wall(eng.id)
  await h.heal(Date.now() + 30_000, false)
  expect(h.paused?.reason).toMatch(/every model pool/)
})
