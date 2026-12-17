import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Holon } from '../src/holon.ts'
import { LOGIN_ASK, askText } from '../src/login.ts'

// 12-06 09:08Z to 12-07 01:11Z: six seats in one org sat on this screen and nobody was asked.
const LOST = 'Login reached its time limit · Please run /login'
const DAY = 24 * 3600_000
let status: number | null
let reads = 0
let home: string
let h: Holon
const mk = (at: string) => new Holon({ home: at, socketPath: join(at, 'holon.sock'), mcpEntry: '/dev/null', loginExpiry: async () => { reads++; return status } })
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'holon-heal-login-')); status = Date.now() + 30 * DAY; reads = 0; h = mk(home) })
afterEach(() => h.shutdown())

const term = (id: string) => (h as any).entry(id).term
const show = async (id: string) => { await h.type(null, id, `printf '%s\\n' '${LOST}'`); await h.wait(null, id, 1000, 10_000) }
const asks = () => h.listEscalations().filter(e => e.from === 'holon' && e.status === 'open')
const stuck = (id: string) => h.list().find(n => n.id === id)!.record!.stuck
const heals = () => h.recentActions().filter(a => a.action === 'heal' && a.args.issue === 'login')

describe('a seat that lost its Claude login', () => {
  it('is restarted on its own seat when the machine login is still good, with no ask and no stuck count', async () => {
    const lead = h.create({ label: 'Director', cli: 'claude', cwd: home, lead: true })
    const s = h.create({ label: 'Design', cli: 'claude', cwd: home, parentId: lead.id })
    await h.wait(null, s.id, 1000, 10_000)
    const before = term(s.id), grade = h.list().find(n => n.id === s.id)!.grade
    await show(s.id)
    const acted = await h.heal(Date.now() + 60_000, false)
    expect(acted.map(a => a.finding.issue)).toEqual(['login'])
    expect(term(s.id)).not.toBe(before)                                   // a new process, same id
    expect(h.list().find(n => n.id === s.id)).toMatchObject({ label: 'Design', cli: 'claude', grade })
    expect(asks()).toHaveLength(0)
    expect(stuck(s.id)).toBe(0)
    expect(heals()).toHaveLength(1)
  }, 40_000)

  it('asks the owner once, naming every seat, when the machine login is gone; renewing it brings them all back', async () => {
    status = null
    const lead = h.create({ label: 'Director', cli: 'claude', cwd: home, lead: true })
    const a = h.create({ label: 'Design', cli: 'claude', cwd: home, parentId: lead.id })
    const b = h.create({ label: 'Sales', cli: 'claude', cwd: home, parentId: lead.id })
    await h.wait(null, b.id, 1000, 10_000)
    const ta = term(a.id), tb = term(b.id)
    await show(a.id); await show(b.id)
    const t0 = Date.now()
    await h.heal(t0 + 60_000, false)
    expect(reads).toBe(1)                                                 // one status read for the pass, not one per seat
    expect(term(a.id)).toBe(ta); expect(term(b.id)).toBe(tb)              // nothing to restart onto
    expect(asks()).toHaveLength(1)
    expect(asks()[0].message.startsWith(LOGIN_ASK)).toBe(true)
    expect(asks()[0].message).toMatch(/Design, Sales/)
    expect(asks()[0].message).toContain('/login')
    // Still logged out an hour later: no second ask, no stuck count, no repeat heal.
    await h.heal(t0 + 30 * 60_000, false); await h.heal(t0 + 60 * 60_000, false)
    expect(h.listEscalations().filter(e => e.from === 'holon')).toHaveLength(1)
    expect(stuck(a.id) + stuck(b.id)).toBe(0)
    expect(heals()).toHaveLength(2)
    // Still unreadable: nothing moves.
    await h.checkLogin(t0 + 61 * 60_000)
    expect(term(a.id)).toBe(ta)
    // The owner runs /login: both seats come back and the ask closes.
    status = Date.now() + 30 * DAY
    await h.checkLogin(t0 + 72 * 60_000)
    expect(term(a.id)).not.toBe(ta); expect(term(b.id)).not.toBe(tb)
    expect(asks()).toHaveLength(0)
    expect(h.listEscalations().find(e => e.from === 'holon')!.answer).toBe('login renewed')
  }, 60_000)

  it('asks when a restart did not help, and the login warner leaves that ask open', async () => {
    const s = h.create({ label: 'Product', cli: 'claude', cwd: home, lead: true })
    await h.wait(null, s.id, 1000, 10_000)
    await show(s.id)
    const t0 = Date.now()
    await h.heal(t0 + 60_000, false)
    const restarted = term(s.id)
    await h.wait(null, s.id, 1000, 10_000)
    await show(s.id)                                                      // the new process says it too
    await h.heal(t0 + 30 * 60_000, false)
    expect(term(s.id)).toBe(restarted)                                    // restarted once, not in a loop
    expect(asks()).toHaveLength(1)
    expect(asks()[0].message).toMatch(/Product/)
    await h.checkLogin(t0 + 31 * 60_000)                                  // same expiry as before: not a renewal
    expect(asks()).toHaveLength(1)
    expect(term(s.id)).toBe(restarted)
  }, 60_000)

  it('raises no second ask when another org on the machine already has one open', async () => {
    h.shutdown()
    const root = mkdtempSync(join(tmpdir(), 'holon-heal-login-root-'))
    mkdirSync(join(root, 'projects', 'a'), { recursive: true }); mkdirSync(join(root, 'projects', 'b'), { recursive: true })
    writeFileSync(join(root, 'projects.json'), JSON.stringify(['a', 'b'].map(slug => ({ slug, name: slug, home: join(root, 'projects', slug) }))))
    status = null
    const a = mk(join(root, 'projects', 'a')), b = mk(join(root, 'projects', 'b'))
    for (const slug of ['a', 'b']) writeFileSync(join(root, 'projects', slug, 'daemon.pid'), String(process.pid))
    try {
      for (const x of [a, b]) {
        h = x
        const s = x.create({ label: 'Director', cli: 'claude', cwd: root, lead: true })
        await x.wait(null, s.id, 1000, 10_000)
        await show(s.id)
        await x.heal(Date.now() + 60_000, false)
      }
      const n = (x: Holon) => x.listEscalations().filter(e => e.status === 'open').length
      expect(n(a) + n(b)).toBe(1)
    } finally { a.shutdown(); b.shutdown(); h = mk(home) }
  }, 60_000)

  // The daemon types its 30-min "unmet goals" nudge into a lost Director; Claude answers it with the same error.
  it('a line typed into a lost seat leaves the ask open, and the ask is not raised twice', async () => {
    status = null
    const s = h.create({ label: 'Director', cli: 'claude', cwd: home, lead: true })
    await h.wait(null, s.id, 1000, 10_000)
    await show(s.id)
    const t0 = Date.now()
    await h.heal(t0 + 60_000, false)
    expect(asks()).toHaveLength(1)
    await h.type(null, s.id, 'echo nudge')
    await h.heal(Date.now(), false)                                       // not quiet: not a sign it works again
    expect(asks()).toHaveLength(1)
    await show(s.id)
    for (const m of [25, 50, 75, 120]) await h.heal(t0 + m * 60_000, false)
    expect(asks()).toHaveLength(1)
    expect(h.listEscalations().filter(e => e.from === 'holon')).toHaveLength(1)
  }, 60_000)

  it('a seat that settles on other output is working again: the ask closes', async () => {
    status = null
    const s = h.create({ label: 'Director', cli: 'claude', cwd: home, lead: true })
    await h.wait(null, s.id, 1000, 10_000)
    await show(s.id)
    await h.heal(Date.now() + 60_000, false)
    expect(asks()).toHaveLength(1)
    await h.type(null, s.id, "clear; printf '%s\\n' 'working again'"); await h.wait(null, s.id, 1000, 10_000)
    await h.heal(Date.now() + 60_000, false)
    expect(asks()).toHaveLength(0)
  }, 60_000)

  it('a second loss after a renewal raises a new ask', async () => {
    status = null
    const s = h.create({ label: 'Director', cli: 'claude', cwd: home, lead: true })
    await h.wait(null, s.id, 1000, 10_000)
    await show(s.id)
    const t0 = Date.now()
    await h.heal(t0 + 60_000, false)
    status = Date.now() + 30 * DAY
    await h.checkLogin(t0 + 11 * 60_000)
    expect(asks()).toHaveLength(0)
    await h.wait(null, s.id, 1000, 10_000)
    status = null                                                         // next month: the same seat, the same text
    await show(s.id)
    await h.heal(t0 + 31 * DAY, false)
    expect(asks()).toHaveLength(1)
    expect(asks()[0].message).toMatch(/Director/)
  }, 60_000)

  it('a daemon restart keeps the ask open until the login is renewed', async () => {
    status = null
    const lead = h.create({ label: 'Director', cli: 'claude', cwd: home, lead: true })
    const s = h.create({ label: 'Design', cli: 'claude', cwd: home, parentId: lead.id })
    await h.wait(null, s.id, 1000, 10_000)
    await show(s.id)
    await h.heal(Date.now() + 60_000, false)
    expect(asks()).toHaveLength(1)
    await h.shutdown('restart')
    h = mk(home)
    await h.restore()
    await h.wait(null, s.id, 1000, 10_000)
    const t0 = Date.now()
    for (const m of [0, 1, 30, 60]) await h.heal(t0 + m * 60_000, false)
    expect(asks()).toHaveLength(1)
    const before = term(s.id)
    status = Date.now() + 30 * DAY
    await h.checkLogin(t0 + 61 * 60_000)
    expect(term(s.id)).not.toBe(before)
    expect(asks()).toHaveLength(0)
    expect(h.listEscalations().find(e => e.from === 'holon')!.answer).toBe('login renewed')
  }, 90_000)

  it('an expired login gives one ask, whichever comes first', async () => {
    status = Date.now() - 60_000
    const s = h.create({ label: 'Director', cli: 'claude', cwd: home, lead: true })
    await h.wait(null, s.id, 1000, 10_000)
    await show(s.id)
    const t0 = Date.now()
    await h.heal(t0 + 60_000, false)
    await h.checkLogin(t0 + 2 * 60_000)
    expect(asks()).toHaveLength(1)
    // The other order: the login watch asked first.
    h.shutdown(); home = mkdtempSync(join(tmpdir(), 'holon-heal-login-')); h = mk(home)
    await h.checkLogin()
    expect(asks().map(a => a.message)).toEqual([askText(status!, Date.now())])
    const s2 = h.create({ label: 'Director', cli: 'claude', cwd: home, lead: true })
    await h.wait(null, s2.id, 1000, 10_000)
    await show(s2.id)
    await h.heal(Date.now() + 60_000, false)
    expect(asks()).toHaveLength(1)
  }, 60_000)

  it('an open ask in an org whose daemon is gone does not silence this one', async () => {
    h.shutdown()
    const root = mkdtempSync(join(tmpdir(), 'holon-heal-login-root-'))
    mkdirSync(join(root, 'projects', 'a'), { recursive: true }); mkdirSync(join(root, 'projects', 'b'), { recursive: true })
    writeFileSync(join(root, 'projects.json'), JSON.stringify(['a', 'b'].map(slug => ({ slug, name: slug, home: join(root, 'projects', slug) }))))
    writeFileSync(join(root, 'projects', 'b', 'escalations.json'), JSON.stringify([{ id: 'esc-0', from: 'holon', to: null, message: 'The Claude login stopped working on 1 seat: Old. x', status: 'open', ts: new Date().toISOString() }]))
    writeFileSync(join(root, 'projects', 'b', 'daemon.pid'), '999998')    // a dead daemon
    status = null
    h = mk(join(root, 'projects', 'a'))
    const s = h.create({ label: 'Director', cli: 'claude', cwd: root, lead: true })
    await h.wait(null, s.id, 1000, 10_000)
    await show(s.id)
    await h.heal(Date.now() + 60_000, false)
    expect(asks()).toHaveLength(1)
  }, 60_000)

  it('a Codex seat with the same text is not touched', async () => {
    const s = h.create({ label: 'Needle', cli: 'codex', cwd: home, lead: true })
    await h.wait(null, s.id, 1000, 10_000)
    const before = term(s.id)
    await show(s.id)
    await h.heal(Date.now() + 60_000, false)
    expect(term(s.id)).toBe(before)
    expect(heals()).toHaveLength(0)
  }, 40_000)
})
