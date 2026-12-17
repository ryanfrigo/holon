import { describe, expect, it } from 'vitest'
import { health, type ActionLine } from '../src/health.ts'

const NOW = Date.parse('2026-12-07T02:00:00Z')
const at = (minAgo: number, caller: string | null, action: string, args?: Record<string, unknown>): ActionLine =>
  ({ ts: new Date(NOW - minAgo * 60_000).toISOString(), caller, action, args })

describe('health', () => {
  it('flags second opinions that never return, the 11-22 to 12-06 fault', () => {
    const h = health([at(60, 'a', 'second_opinion'), at(50, 'a', 'second_opinion'), at(40, 'b', 'second_opinion')], ['a', 'b'], NOW)
    expect(h).toMatchObject({ asks: 3, verdicts: 0 })
    expect(h.faults).toContain('no verdict returned for 3 second opinions')
  })
  it('counts a failover as the same ask, and is quiet when verdicts return', () => {
    const h = health([at(9, 'a', 'second_opinion'), at(8, 'a', 'reviewer_failover'), at(8, 'a', 'second_opinion'), at(7, 'r', 'verdict'),
      at(6, 'b', 'message')], ['a', 'b'], NOW)
    expect(h).toMatchObject({ asks: 1, verdicts: 1, failovers: 1, faults: [] })
  })
  it('adds up sleep as the union of intervals: dark wakes inside one long sleep are not counted twice', () => {
    const h = health([at(600, null, 'slept', { minutes: 17 }), at(583, null, 'slept', { minutes: 17 }), at(70, null, 'slept', { minutes: 1219 }),
      at(5, 'a', 'message')], ['a'], NOW)
    expect(h.sleptMin).toBe(1219)
    expect(h.faults).toEqual(['the computer slept 1219 min of the last 24 h'])   // 3.7 h awake: too short to blame a head
  })
  it('names a head that did nothing in an awake day, and ignores lines outside the window', () => {
    const h = health([at(30, 'a', 'message'), at(25 * 60, 'b', 'message')], ['a', 'b'], NOW)
    expect(h.actions).toEqual({ a: 1, b: 0 })
    expect(h.faults).toEqual(['b did nothing in 24 h awake'])
  })
  // 12-07/08: one org stood paused 15 h for a quota wall, and the memo's health lines showed only the sleep.
  it('adds up the time the org stood paused, a closed pause from its resume and an open one to now', () => {
    const h = health([at(600, null, 'pause', { reason: 'every model pool this org can use is out (claude); resumes at 01:33 PM' }),
      at(480, null, 'resume', { since: new Date(NOW - 600 * 60_000).toISOString() }),
      at(30, null, 'pause', { reason: 'every model pool this org can use is out (claude); resumes at 11:00 AM' }), at(5, 'a', 'message')], ['a'], NOW)
    expect(h.pausedMin).toBe(150)
    expect(h.faults).toEqual(['the org stood paused 150 min of the last 24 h (last reason: every model pool this org can use is out (claude))'])
  })
  it('counts only the part of a pause that lies in the window', () => {
    const h = health([at(23 * 60, null, 'resume', { since: new Date(NOW - 30 * 3_600_000).toISOString() }), at(5, 'a', 'message')], ['a'], NOW)
    expect(h).toMatchObject({ pausedMin: 60, faults: ['the org stood paused 60 min of the last 24 h'] })
  })

  it('flags merges that ran no test and merges that went round the tool', () => {
    const h = health([at(50, 'a', 'merged', { commit: 'c1', ms: { rebase: 20, test: 0, total: 200 } }),
      at(40, 'a', 'merged', { commit: 'c2', ms: { rebase: 20, test: 21_000, total: 21_300 } }),
      at(30, 'a', 'merged', { commit: 'c3', ms: { rebase: 20, test: 0, total: 90 }, testsSkipped: true })], ['a'], NOW, 24, 4)
    expect(h).toMatchObject({ merged: 3, untested: 1, outside: 4 })
    expect(h.faults).toEqual(['1 of 3 merges ran no test (set the org test command)', '4 merge commits reached the base branch outside merge_report: no test and no gate ran on them'])
    expect(health([at(40, 'a', 'merged', { commit: 'c2', ms: { test: 900 } })], ['a'], NOW).faults).toEqual([])
  })
})
