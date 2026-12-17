import { describe, expect, it } from 'vitest'
import { foldSlept, idleSeats, waitingLevel } from '../src/board.ts'
import { nudgeButtons } from '../src/asks.ts'

const log = (action: string, ts: string, args: Record<string, unknown> = {}) => ({ ts, action, args })

describe('idleSeats', () => {
  it('counts quiet agent seats, never shells, running or exited seats', () => {
    expect(idleSeats([
      { cli: 'claude', state: 'quiet' }, { cli: 'codex', state: 'running' },
      { cli: 'shell', state: 'quiet' }, { cli: 'claude', state: 'exited' },
    ])).toBe(1)
  })
  it('gives a lone quiet Director as 1, the case Board and Health disagreed on', () => {
    expect(idleSeats([{ cli: 'claude', state: 'quiet' }])).toBe(1)
  })
})

describe('foldSlept', () => {
  it('folds a run of slept into one row with the count and total minutes', () => {
    const rows = foldSlept([log('heartbeat', '1'), log('slept', '2', { minutes: 5 }), log('slept', '3', { minutes: 7 }), log('slept', '4', { minutes: 'x' }), log('restore', '5'), log('slept', '6', { minutes: 2 })])
    expect(rows.map(r => [r.entry.action, r.count, r.minutes])).toEqual([['heartbeat', 1, 0], ['slept', 3, 12], ['restore', 1, 0], ['slept', 1, 2]])
    expect(rows[1].first).toBe('2')
    expect(rows[1].entry.ts).toBe('4')
  })
  it('leaves other actions alone and does not mutate its input', () => {
    const input = [log('slept', '1', { minutes: 1 }), log('slept', '2', { minutes: 1 })]
    foldSlept(input)
    expect(input).toHaveLength(2)
    expect(foldSlept([log('a', '1'), log('a', '2')])).toHaveLength(2)
  })
})

describe('waitingLevel', () => {
  const now = Date.parse('2026-11-06T12:00:00Z')
  const old = '2026-11-02T12:00:00Z'
  it('does not turn red for an ask that waits on the owner', () => {
    expect(waitingLevel([{ to: null, ts: old }], now)).toBe('watch')
  })
  it('stays red for an old ask between seats', () => {
    expect(waitingLevel([{ to: 'seat-1', ts: old }], now)).toBe('bad')
    expect(waitingLevel([{ to: 'seat-1', ts: '2026-11-06T11:55:00Z' }], now)).toBe('watch')
  })
  it('is good with no asks', () => expect(waitingLevel([], now)).toBe('good'))
})

describe('answer buttons on the Board card', () => {
  it('match the notification: recommended first and starred, none for open or multi-item asks', () => {
    expect(nudgeButtons({ recommend: 'yes' }).map(b => b.text)).toEqual(['★ Yes', 'No'])
    expect(nudgeButtons({ recommend: 'no' }).map(b => b.answer)).toEqual(['no', 'yes'])
    expect(nudgeButtons({})).toEqual([])
    expect(nudgeButtons({ recommend: 'yes', items: [{ text: 'a' }] })).toEqual([])
  })
})
