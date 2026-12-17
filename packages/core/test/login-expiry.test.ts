import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Holon } from '../src/holon.ts'
import { LoginWatch, askText, parseLoginExpiry } from '../src/login.ts'

// The status reader is injected: no test starts a real claude, and none reads a token.
const EXPIRES = Date.parse('2026-11-07T07:19:00Z')
const H = 3600_000
let h: Holon
let status: number | null | 'throw'
let reads = 0
let now: number
const mk = (root?: string) => {
  const home = root ?? mkdtempSync(join(tmpdir(), 'holon-login-'))
  const x = new Holon({
    home, socketPath: join(home, 'holon.sock'), mcpEntry: '/dev/null',
    power: async () => ({ source: 'ac', pct: 90 }),
    loginExpiry: async () => { reads++; if (status === 'throw') throw new Error('no claude'); return status },
  })
  vi.spyOn(x, 'list').mockImplementation(() => [])
  return x
}
beforeEach(() => { vi.useFakeTimers(); now = EXPIRES - 40 * H; vi.setSystemTime(now); status = EXPIRES; reads = 0; h = mk() })
afterEach(() => { h.shutdown(); vi.useRealTimers(); vi.restoreAllMocks() })

const tick = async (ms = 11 * 60_000) => { now += ms; vi.setSystemTime(now); await h.checkLogin() }
const open = () => h.listEscalations().filter(e => e.from === 'holon' && e.status === 'open')

describe('parseLoginExpiry', () => {
  it('reads only loginExpiresAt', () => {
    expect(parseLoginExpiry(JSON.stringify({ loggedIn: true, token: 'x', loginExpiresAt: '2026-11-07T07:19:00Z' }))).toBe(EXPIRES)
  })
  it('garbage, a missing field and a bad date are null', () => {
    expect(parseLoginExpiry('')).toBeNull()
    expect(parseLoginExpiry('not json')).toBeNull()
    expect(parseLoginExpiry('{"loggedIn":false}')).toBeNull()
    expect(parseLoginExpiry('{"loginExpiresAt":"soon"}')).toBeNull()
  })
})

describe('login ask across orgs', () => {
  const fake = (sent: boolean) => {
    const asks: string[] = []
    const watch = new LoginWatch({
      status: async () => EXPIRES,
      claim: () => true,
      ask: message => { asks.push(message); return 'esc-1' },
      clearAsk: () => {},
      asks: () => [],
      sentAnywhere: () => sent,
      now: () => EXPIRES - 40 * H,
    })
    return { watch, asks }
  }
  it('does not ask when another org on the machine already sent the same text', async () => {
    const { watch, asks } = fake(true)
    await watch.check()
    expect(asks).toHaveLength(0)
  })
  it('asks once when no org has sent it', async () => {
    const { watch, asks } = fake(false)
    await watch.check()
    expect(asks).toEqual([askText(EXPIRES, EXPIRES - 40 * H)])
  })
})

describe('login expiry ask', () => {
  it('asks once within 7 days, says when and to run /login, and not again', async () => {
    await tick(); await tick(); await tick()
    expect(open()).toHaveLength(1)
    expect(open()[0]).toMatchObject({ to: null, kind: 'need' })
    expect(open()[0].message).toContain('2026-11-07 07:19 UTC')
    expect(open()[0].message).toContain('/login')
  })
  it('asks nothing while the login is more than 7 days out', async () => {
    now = EXPIRES - 8 * 24 * H; vi.setSystemTime(now)
    await tick()
    expect(open()).toHaveLength(0)
  })
  // A 48h warning fell after the owner left for a week; 7 days lets him renew before he goes.
  it('asks 6 days ahead', async () => {
    now = EXPIRES - 6 * 24 * H; vi.setSystemTime(now)
    await tick()
    expect(open()).toHaveLength(1)
  })
  it('closes itself when the login is renewed', async () => {
    await tick()
    status = EXPIRES + 30 * 24 * H
    await tick()
    expect(open()).toHaveLength(0)
  })
  it('an owner answer with the date unchanged is not asked again; the expired text still fires once', async () => {
    await tick()
    h.answer(null, open()[0].id, 'ok')
    expect(open()).toHaveLength(0)
    await tick(); await tick()
    expect(h.listEscalations().filter(e => e.from === 'holon')).toHaveLength(1)
    now = EXPIRES + H; vi.setSystemTime(now)
    await tick(); await tick()
    const all = h.listEscalations().filter(e => e.from === 'holon')
    expect(all).toHaveLength(2)
    expect(all[1].message).toContain('expired')
    await tick(); await tick()
    expect(h.listEscalations().filter(e => e.from === 'holon')).toHaveLength(2)
  })
  it('a daemon that is not the warner and holds no login ask never reads the status', async () => {
    const root = mkdtempSync(join(tmpdir(), 'holon-login-root-'))
    mkdirSync(join(root, 'projects', 'a'), { recursive: true }); mkdirSync(join(root, 'projects', 'b'), { recursive: true })
    const a = mk(join(root, 'projects', 'a')), b = mk(join(root, 'projects', 'b'))
    try {
      now += 11 * 60_000; vi.setSystemTime(now)
      await a.checkAwake()   // a holds a fresh warner lock
      reads = 0
      await b.checkLogin()
      expect(reads).toBe(0)
      await a.checkLogin()
      expect(reads).toBe(1)
    } finally { a.shutdown(); b.shutdown() }
  })
  it('a date that moves later but is still near replaces the ask, never two', async () => {
    await tick()
    status = EXPIRES + 5 * H
    await tick()
    expect(open()).toHaveLength(1)
    expect(open()[0].message).toContain('2026-11-07 12:19 UTC')
  })
  it('a failed or missing status raises nothing and closes nothing', async () => {
    status = null; await tick()
    status = 'throw'; await tick()
    expect(open()).toHaveLength(0)
    status = EXPIRES; await tick()
    status = null; await tick(); status = 'throw'; await tick()
    expect(open()).toHaveLength(1)
  })
  it('an expired login is still asked about', async () => {
    now = EXPIRES + H; vi.setSystemTime(now)
    await tick()
    expect(open()[0].message).toContain('expired')
  })
  it('the awake warner does not clear it when the Mac wakes or plugs in', async () => {
    await tick()
    h.systemResume(60 * 60_000)
    await h.checkAwake()
    expect(open()).toHaveLength(1)
  })
  it('only the warner asks: a second org on the machine stays quiet', async () => {
    const root = mkdtempSync(join(tmpdir(), 'holon-login-root-'))
    mkdirSync(join(root, 'projects', 'a'), { recursive: true }); mkdirSync(join(root, 'projects', 'b'), { recursive: true })
    const a = mk(join(root, 'projects', 'a')), b = mk(join(root, 'projects', 'b'))
    try {
      await a.checkAwake()   // a claims the warner file first
      now += 11 * 60_000; vi.setSystemTime(now)
      await b.checkLogin(); await a.checkLogin()
      const n = (x: Holon) => x.listEscalations().filter(e => e.status === 'open').length
      expect(n(a) + n(b)).toBe(1)
    } finally { a.shutdown(); b.shutdown() }
  })
})
