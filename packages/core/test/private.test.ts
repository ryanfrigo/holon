import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Holon } from '../src/holon.ts'
import { DEFAULT_SETTINGS, dutyDue, mergeSettings, place } from '../src/org.ts'
import { PRIVATE_MODELS } from '../src/digest.ts'
import { redact, scrub } from '../src/watcher.ts'
import { seen } from '../../../test-support/seen.ts'

let home: string
let h: Holon
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'holon-'))
  h = new Holon({ home, socketPath: join(home, 'holon.sock'), mcpEntry: '/dev/null' })
})
afterEach(() => h.shutdown())

const running = (directorId: string) => {
  ;(h as any).directive = { text: 't', workspace: home, directorId, goals: ['g1'], deliverables: [], status: 'running', startedAt: new Date().toISOString(), shape: 'hierarchy', template: 'departments' }
}
const later = (min: number) => Date.now() + min * 60_000
const quiet = async (id: string) => {
  await seen(h, id, /\S/)
  await vi.waitFor(() => expect(h.list().find(n => n.id === id)?.state).toBe('quiet'), { timeout: 20_000, interval: 50 })
}

describe('a private project (settings.privacy strict)', () => {
  it('forces every free switch off, whatever else the same update says', () => {
    const s = mergeSettings(DEFAULT_SETTINGS, { privacy: 'strict', freeFirst: true, opencodeGo: true, freePools: { opencode: true, omniroute: true, openrouter: true } })
    expect(s.freePools).toEqual({ opencode: false, omniroute: false, openrouter: false })
    expect(s.freeFirst).toBe(false)
    expect(s.opencodeGo).toBe(false)
    // A later update cannot switch a pool back on while it stays strict.
    expect(mergeSettings(s, { freePools: { opencode: true, omniroute: false, openrouter: false } }).freePools.opencode).toBe(false)
    expect(place(0, 'claude', s)).toMatchObject({ cli: 'claude', grade: 1 })
    expect(mergeSettings(DEFAULT_SETTINGS, { privacy: 'nonsense' as never }).privacy).toBe('open')
  })

  it('no seat opens on another vendor: a free builder becomes Claude G1, and opencode, gemini and hermes are refused', () => {
    const dir = h.create({ label: 'Director', cli: 'claude', cwd: home, lead: true })
    running(dir.id)
    h.setSettings({ privacy: 'strict' })
    const b = h.spawn(dir.id, { label: 'Builder', cli: 'opencode', cwd: home, grade: 0 }) as ReturnType<Holon['spawn']> & { reroute?: string }
    expect(b).toMatchObject({ cli: 'claude', grade: 1 })
    expect(b.reroute).toMatch(/private/)
    const c = h.spawn(dir.id, { label: 'Helper', cli: 'opencode', cwd: home, why: 'G1: test' })
    expect(c.cli).toBe('claude')
    for (const cli of ['opencode', 'gemini', 'hermes'] as const) expect(() => h.create({ label: 'X', cli, cwd: home })).toThrow(/private/)
    expect(h.needleCli('claude')).not.toBe('opencode')
    expect(h.needleCli('codex')).toBe('claude')
  })

  it("the daemon's own model calls stay on the owner's plan, and every brief carries the rule", async () => {
    const dir = h.create({ label: 'Director', cli: 'claude', cwd: home, lead: true })
    running(dir.id)
    let models: string[] | undefined = ['unset']
    await h.refreshDigest(Date.now(), true, async (_i, m) => { models = m; return '- ok' })
    expect(models).toBeUndefined()                       // open: the default list
    h.setSettings({ privacy: 'strict' })
    await h.refreshDigest(Date.now(), true, async (_i, m) => { models = m; return '- ok' })
    expect(models).toEqual(PRIVATE_MODELS)
    expect(PRIVATE_MODELS.every(m => m.startsWith('claude:'))).toBe(true)
    writeFileSync(join(home, 'CULTURE.md'), '1. Be kind.\n')
    expect(h.culture()).toMatch(/Be kind[\s\S]*nothing about it reaches a free or third-party model/)
    h.setSettings({ privacy: 'open' })
    expect(h.culture()).toBe('1. Be kind.\n')
  })
})

it('what goes to an outside model loses emails, VINs and phone numbers; the secret scan still reads plain redact', () => {
  const text = 'Mail sam@example.com about 1C4HJXEN5MW123456, call (512) 555-0134 or 512-555-0134. Order 20261205 shipped 12 cars at 3.5 percent.'
  const out = scrub(text)
  expect(out).toBe('Mail [email] about [vin], call [phone] or [phone]. Order 20261205 shipped 12 cars at 3.5 percent.')
  expect(redact(text)).toBe(text)
  expect(scrub('commit 1234567890abcdef1 and PLAINWORDTOKENXYZ')).toBe('commit 1234567890abcdef1 and PLAINWORDTOKENXYZ')
})

describe('standing duties', () => {
  it('a duty with a time of day runs once a day at that time', () => {
    const d = { dept: 'Board', charter: '', persona: '', grade: 1 as const, duty: 'write the memo', at: '08:00' }
    const day = (h: number, m = 0) => new Date(2026, 11, 5, h, m).getTime()
    expect(dutyDue(d, day(7) - 86_400_000, day(7, 59))).toBe(false)    // not yet 08:00
    expect(dutyDue(d, day(7) - 86_400_000, day(8, 1))).toBe(true)
    expect(dutyDue(d, day(8, 1), day(15))).toBe(false)                 // already ran today
    expect(dutyDue(d, day(8, 1), day(8, 2) + 86_400_000)).toBe(true)   // tomorrow
    expect(dutyDue({ ...d, at: undefined, everyMin: 60 }, day(8), day(8, 59))).toBe(false)
    expect(dutyDue({ ...d, at: undefined, everyMin: 60 }, day(8), day(9))).toBe(true)
    expect(mergeSettings(DEFAULT_SETTINGS, { departments: [{ ...d, at: '25:00' }] }).departments[0]!.at).toBeUndefined()
  })

  it('a head closed while idle is woken for its duty, and the time it ran outlives the head and the daemon', async () => {
    const dir = h.create({ label: 'Director', cli: 'claude', cwd: home, lead: true })
    running(dir.id)
    h.setSettings({ departments: [{ dept: 'Sales', charter: 'dealers', persona: 'direct', grade: 1, duty: 'send the day\'s dealer emails', everyMin: 120 }] })
    const sales = await h.openDepartment(dir.id, 'Sales')
    await quiet(sales.id)
    expect(h.bench(later(31))).toEqual([sales.id])
    expect(h.list().some(n => n.dept === 'Sales')).toBe(false)
    expect(await h.duties(later(60))).toEqual([])                       // not due yet
    const woke = await h.duties(later(200))
    expect(woke).toHaveLength(1)
    expect(woke[0]).not.toBe(sales.id)                                   // a fresh head
    expect(h.list().find(n => n.dept === 'Sales')?.id).toBe(woke[0])
    await seen(h, woke[0]!, /Standing duty/)
    const saved = JSON.parse(readFileSync(join(home, 'directive.json'), 'utf8'))
    expect(Date.parse(saved.dutyAt.Sales)).toBeGreaterThan(Date.now() + 199 * 60_000)
    expect(await h.duties(later(210))).toEqual([])                      // not twice
    // A department nobody opened has no duty to wake for.
    h.setSettings({ departments: [...h.getSettings().departments, { dept: 'Design', charter: 'ui', persona: 'p', grade: 1, duty: 'audit', everyMin: 1 }] })
    expect(await h.duties(later(400))).not.toContain(undefined)
    expect(h.list().some(n => n.dept === 'Design')).toBe(false)
  })

  it('while the Claude week is on pace to run out, a duty that would wake a head on Claude waits', async () => {
    const dir = h.create({ label: 'Director', cli: 'claude', cwd: home, lead: true })
    running(dir.id)
    h.setSettings({ privacy: 'strict', departments: [{ dept: 'Sales', charter: 'dealers', persona: 'direct', grade: 1, duty: 'send the day\'s dealer emails', everyMin: 120 }] })
    ;(h as any).directive.benched = { Sales: { id: 'sales-0000', at: new Date().toISOString() } }
    const week = (usedPct: number) => writeFileSync(join(home, 'claude-plan.json'), JSON.stringify({ at: Date.now(),
      plan: { bars: [{ label: 'week', usedPct, resetsAt: new Date(later(72 * 60)).toISOString() }] } }))
    week(78)   // out in about 27 h, reset in 72 h; a private org has no free pool
    expect(await h.duties(later(200))).toEqual([])
    expect(h.list().some(n => n.dept === 'Sales')).toBe(false)
    expect(h.recentActions().some(a => a.action === 'duty' && /week/.test(String(a.args.skipped)))).toBe(true)
    week(40)   // on pace to last: the next period wakes it
    expect(await h.duties(later(400))).toHaveLength(1)
  })
})
